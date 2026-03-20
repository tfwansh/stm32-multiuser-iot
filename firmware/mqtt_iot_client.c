/**
 ******************************************************************************
 * @file    mqtt_iot_client.c
 * @brief   Multi-User IoT Control System - PRODUCTION READY
 * @version 5.0.0 FINAL
 *
 * COMPLETE SOLUTION:
 * - Non-blocking callbacks (state flag-based)
 * - Adaptive flow control (10/3/100ms tuning)
 * - Auto-reconnection with cleanup
 * - Circuit breaker (zombie detection)
 * - Triple watchdog (flow cycles, no publish, low success)
 * - Proper state reset on reconnect
 * - Visual LED feedback
 * - Safe integer operations (no underflow)
 ******************************************************************************
 */

#include "mqtt_iot_client.h"
#include "b_u585i_iot02a.h"
#include "custom_adc.h"
#include "custom_dac.h"
#include "webserver_sensors.h"
#include "script_engine.h"

#include "MQTTClient.h"
#include "net_connect.h"
#include "net_internals.h"
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/* ==================== CONFIGURATION ==================== */
#define MAX_YIELD_FAILURES 3
#define TELEMETRY_BACKPRESSURE_THRESHOLD 10
#define BACKPRESSURE_DECAY_RATE 3
#define BACKPRESSURE_MIN_PAUSE_MS 100
#define MIN_STATE_PUBLISH_INTERVAL_MS 50
#define STATE_BACKPRESSURE_THRESHOLD 20
#define MAX_FLOW_CONTROL_CYCLES 10
#define NO_PUBLISH_TIMEOUT_MS 10000
#define MIN_SUCCESS_RATE_PERCENT 20

/* ==================== GLOBALS ==================== */
static MQTTClient mqtt_client;
static Network mqtt_network;
static unsigned char sendbuf[MQTT_SEND_BUFFER_SIZE];
static unsigned char readbuf[MQTT_READ_BUFFER_SIZE];
static int32_t g_sock = -1;

static uint32_t g_publish_interval_ms = DEFAULT_PUBLISH_INTERVAL_MS;

/* Flow Control State */
static uint32_t g_consecutive_telemetry_failures = 0;
static uint32_t g_consecutive_yield_failures = 0;
static uint32_t g_total_telemetry_publishes = 0;
static uint32_t g_failed_telemetry_publishes = 0;
static bool g_telemetry_flow_paused = false;

/* State Update Control */
static uint32_t g_last_state_publish_time = 0;
static uint32_t g_total_state_publishes = 0;
static uint32_t g_failed_state_publishes = 0;
static volatile bool g_state_update_pending = false;

/* Circuit Breaker / Watchdog */
static uint32_t g_total_flow_control_cycles = 0;
static uint32_t g_last_successful_publish = 0;

/* Diagnostics */
static uint32_t g_last_yield_time = 0;
static uint32_t g_max_yield_gap = 0;

/* ==================== COALESCING & PAUSE STATE ==================== */
/* Holds the last telemetry payload; the device only ever attempts to publish
 * this latest buffer */
static char g_latest_telemetry[384];
static volatile bool g_telemetry_pending = false;
static uint32_t g_last_telemetry_send_time = 0;

/* Pause control for immediate backoff (shared with flow control) */
static uint32_t g_pause_start_time = 0;

/* ==================== NETWORK LAYER ==================== */

int mqtt_net_read(Network *n, unsigned char *buffer, int len, int timeout_ms) {
  int r = net_recv(g_sock, buffer, len, NET_MSG_DONTWAIT);
  return (r > 0) ? r : 0;
}

int mqtt_net_write(Network *n, unsigned char *buffer, int len, int timeout_ms) {
  int total_sent = 0;
  uint32_t start_tick = HAL_GetTick();

  while (total_sent < len) {
    int rc = net_send(g_sock, buffer + total_sent, len - total_sent,
                      NET_MSG_DONTWAIT);

    if (rc > 0) {
      total_sent += rc;
    } else if (rc == NET_ERROR_WOULD_BLOCK) {
      uint32_t elapsed = HAL_GetTick() - start_tick;
      if (elapsed > timeout_ms) {
        return -1;
      }
      HAL_Delay(10);
    } else {
      return -1;
    }
  }

  return total_sent;
}

void mqtt_net_disconnect(Network *n) {
  if (g_sock >= 0) {
    net_closesocket(g_sock);
    g_sock = -1;
  }
}

/* ==================== JSON PARSER ==================== */

int json_get_value(const char *json, const char *key, char *value_out,
                   int max_len) {
  char search_key[32];
  snprintf(search_key, sizeof(search_key), "\"%s\"", key);

  char *key_ptr = strstr(json, search_key);
  if (!key_ptr)
    return 0;

  char *val_start = strchr(key_ptr, ':');
  if (!val_start)
    return 0;
  val_start++;

  while (*val_start == ' ' || *val_start == '\t')
    val_start++;

  char *val_end;
  if (*val_start == '"') {
    val_start++;
    val_end = strchr(val_start, '"');
  } else {
    val_end = strpbrk(val_start, ",}");
  }

  if (!val_end)
    return 0;

  int len = val_end - val_start;
  if (len >= max_len)
    len = max_len - 1;

  strncpy(value_out, val_start, len);
  value_out[len] = '\0';
  return 1;
}

/* ==================== FLOW CONTROL ==================== */

static bool telemetry_flow_control_check(void) {
  uint32_t now = HAL_GetTick();

  if (g_telemetry_flow_paused) {
    uint32_t pause_duration = now - g_pause_start_time;

    if (pause_duration < BACKPRESSURE_MIN_PAUSE_MS) {
      return false;
    }

    // SAFE decrement (prevent underflow)
    if (g_consecutive_telemetry_failures >= BACKPRESSURE_DECAY_RATE) {
      g_consecutive_telemetry_failures -= BACKPRESSURE_DECAY_RATE;
    } else {
      g_consecutive_telemetry_failures = 0;
    }

    if (g_consecutive_telemetry_failures == 0) {
      g_telemetry_flow_paused = false;
      printf("[FLOW] ✓ Resumed after %lu ms\n", pause_duration);
      return true;
    }

    return false;
  }

  if (g_consecutive_telemetry_failures >= TELEMETRY_BACKPRESSURE_THRESHOLD) {
    g_telemetry_flow_paused = true;
    g_pause_start_time = HAL_GetTick();
    g_total_flow_control_cycles++;
    printf("[FLOW] ⚠ Paused (%lu/%d) [cycle #%lu]\n",
           g_consecutive_telemetry_failures, TELEMETRY_BACKPRESSURE_THRESHOLD,
           g_total_flow_control_cycles);
    return false;
  }

  return true;
}

/* ==================== STATE PUBLISHING ==================== */

void publish_state(void) {
  uint32_t now = HAL_GetTick();

  if ((now - g_last_state_publish_time) < MIN_STATE_PUBLISH_INTERVAL_MS) {
    return;
  }
  g_last_state_publish_time = now;

  if (g_consecutive_telemetry_failures > STATE_BACKPRESSURE_THRESHOLD) {
    return;
  }

  uint32_t dac1 = Custom_DAC_Get_Value(1);
  uint32_t dac2 = Custom_DAC_Get_Value(2);
  int led6_status = HAL_GPIO_ReadPin(GPIOH, GPIO_PIN_7);

  char json_payload[512];
  snprintf(json_payload, sizeof(json_payload),
           "{"
           "\"board_id\":\"%s\","
           "\"online\":true,"
           "\"ts\":%lu,"
           "\"uptime_ms\":%lu,"
           "\"dac\":{\"dac1\":%lu,\"dac2\":%lu},"
           "\"actuators\":{\"led6\":%s},"
           "\"latency_ms\":%lu,"
           "\"fw\":\"v5.0.0-final\""
           "}",
           MQTT_CLIENT_ID, now, HAL_GetTick(), dac1, dac2,
           led6_status ? "true" : "false", g_publish_interval_ms);

  MQTTMessage message;
  message.payload = json_payload;
  message.payloadlen = strlen(json_payload);
  message.qos = QOS0;
  message.retained = 1;

  g_total_state_publishes++;
  int rc = MQTTPublish(&mqtt_client, TOPIC_STATE, &message);

  if (rc != 0) {
    g_failed_state_publishes++;
    g_consecutive_telemetry_failures++;
  } else {
    if (g_consecutive_telemetry_failures > 0) {
      g_consecutive_telemetry_failures--;
    }
  }
}

/* ==================== TELEMETRY PUBLISHING ==================== */

static int publish_telemetry_fast(const char *payload) {
  if (!telemetry_flow_control_check()) {
    return -2;
  }

  MQTTMessage message;
  message.payload = (void *)payload;
  message.payloadlen = strlen(payload);
  message.qos = QOS0;
  message.retained = 0;

  g_total_telemetry_publishes++;
  int rc = MQTTPublish(&mqtt_client, TOPIC_TELEMETRY, &message);

  if (rc == 0) {
    g_consecutive_telemetry_failures = 0;
    g_last_successful_publish = HAL_GetTick();
    return 0;
  } else {
    /* Immediate backoff: mark a pause start so telemetry_flow_control_check
     * will block briefly */
    g_consecutive_telemetry_failures++;
    g_failed_telemetry_publishes++;

    g_telemetry_flow_paused = true;
    g_pause_start_time = HAL_GetTick();

    printf("[FLOW] publish fail -> backoff for %d ms (fails=%lu)\n",
           BACKPRESSURE_MIN_PAUSE_MS, g_consecutive_telemetry_failures);

    return -1;
  }
}

/* ==================== COMMAND & SCRIPT HANDLERS ==================== */

void script_arrived_callback(MessageData *md) {
  MQTTMessage *msg = md->message;
  char payload[1024];

  int len = (msg->payloadlen < sizeof(payload) - 1) ? msg->payloadlen
                                                    : sizeof(payload) - 1;
  memcpy(payload, msg->payload, len);
  payload[len] = '\0';

  if (script_parse(payload)) {
      printf("[SCRIPT] Successfully parsed %d bytes.\n", len);
  } else {
      printf("[SCRIPT] Failed to parse script.\n");
  }
}

void message_arrived_callback(MessageData *md) {
  MQTTMessage *msg = md->message;
  char payload[256];

  int len = (msg->payloadlen < sizeof(payload) - 1) ? msg->payloadlen
                                                    : sizeof(payload) - 1;
  memcpy(payload, msg->payload, len);
  payload[len] = '\0';

  char cmd_str[16] = {0};
  char val_str[16] = {0};

  if (!json_get_value(payload, "cmd", cmd_str, sizeof(cmd_str))) {
    return;
  }

  json_get_value(payload, "value", val_str, sizeof(val_str));

  int value_int = atoi(val_str);
  if (strstr(val_str, "true"))
    value_int = 1;
  if (strstr(val_str, "false"))
    value_int = 0;

  int state_changed = 0;

  if (strcmp(cmd_str, "DAC1") == 0) {
    value_int = (value_int < 0) ? 0 : (value_int > 4095) ? 4095 : value_int;
    Custom_DAC_Set_Value(1, (uint32_t)value_int);
    printf("[CMD] DAC1=%d\n", value_int);
    state_changed = 1;

  } else if (strcmp(cmd_str, "DAC2") == 0) {
    value_int = (value_int < 0) ? 0 : (value_int > 4095) ? 4095 : value_int;
    Custom_DAC_Set_Value(2, (uint32_t)value_int);
    printf("[CMD] DAC2=%d\n", value_int);
    state_changed = 1;

  } else if (strcmp(cmd_str, "LED6") == 0) {
    if (value_int) {
      BSP_LED_On(LED6);
    } else {
      BSP_LED_Off(LED6);
    }
    printf("[CMD] LED6=%d\n", value_int);
    state_changed = 1;

  } else if (strcmp(cmd_str, "LATENCY") == 0) {
    if (value_int < MIN_PUBLISH_INTERVAL_MS)
      value_int = MIN_PUBLISH_INTERVAL_MS;
    if (value_int > MAX_PUBLISH_INTERVAL_MS)
      value_int = MAX_PUBLISH_INTERVAL_MS;
    g_publish_interval_ms = (uint32_t)value_int;
    printf("[CMD] LATENCY=%lums\n", g_publish_interval_ms);
    state_changed = 1;
  }

  if (state_changed) {
    g_state_update_pending = true;
    g_last_successful_publish = HAL_GetTick();
  }
}

/* ==================== CONNECTION MANAGEMENT ==================== */

static int mqtt_connect_broker(void) {
  net_sockaddr_t addr = {0};
  MQTTPacket_connectData conn_data = MQTTPacket_connectData_initializer;

  g_sock = net_socket(NET_AF_INET, NET_SOCK_STREAM, NET_IPPROTO_TCP);
  if (g_sock < 0) {
    return -1;
  }

  addr.sa_family = NET_AF_INET;
  addr.sa_len = sizeof(addr);
  net_set_port(&addr, MQTT_BROKER_PORT);

  if (net_if_gethostbyname(NULL, &addr, (char_t *)MQTT_BROKER_HOST) != NET_OK) {
    net_closesocket(g_sock);
    g_sock = -1;
    return -1;
  }

  if (net_connect(g_sock, &addr, sizeof(addr)) != NET_OK) {
    net_closesocket(g_sock);
    g_sock = -1;
    return -1;
  }

  mqtt_network.mqttread = mqtt_net_read;
  mqtt_network.mqttwrite = mqtt_net_write;
  mqtt_network.disconnect = mqtt_net_disconnect;

  MQTTClientInit(&mqtt_client, &mqtt_network, 3000, sendbuf, sizeof(sendbuf),
                 readbuf, sizeof(readbuf));

  conn_data.MQTTVersion = 4;
  conn_data.clientID.cstring = MQTT_CLIENT_ID;
  conn_data.keepAliveInterval = MQTT_KEEPALIVE;
  conn_data.cleansession =
      0; /* preserve subscriptions on broker; reduces reconnect churn */

  conn_data.willFlag = 1;
  conn_data.will.topicName.cstring = TOPIC_STATUS;
  conn_data.will.message.cstring = "{\"online\":false}";
  conn_data.will.qos = QOS1;
  conn_data.will.retained = 1;

  int rc = MQTTConnect(&mqtt_client, &conn_data);
  if (rc != 0) {
    mqtt_net_disconnect(&mqtt_network);
    return -1;
  }

  return 0;
}

static int mqtt_subscribe_commands(void) {
  int rc = MQTTSubscribe(&mqtt_client, TOPIC_COMMANDS, QOS1,
                         message_arrived_callback);
  if (rc == 0) {
      rc = MQTTSubscribe(&mqtt_client, TOPIC_SCRIPT, QOS1,
                         script_arrived_callback);
  }
  return (rc == 0) ? 0 : -1;
}

/* ==================== MAIN LOOP ==================== */

void mqtt_iot_client_run(void) {
  BSP_LED_Init(LED6);
  Custom_ADC_Init();
  Custom_DAC_Init();
  script_engine_init();

  float temperature, humidity, pressure;
  uint32_t last_telemetry_publish = 0;
  uint32_t last_stats_print = 0;
  uint32_t last_reconnect_attempt = 0;
  uint32_t reconnect_count = 0;
  int connected = 0;

  printf("\n╔══════════════════════════════════════════════════════════╗\n");
  printf("║  STM32 Multi-User IoT System v5.0.0 PRODUCTION FINAL    ║\n");
  printf("║  Board: %-48s ║\n", MQTT_CLIENT_ID);
  printf("║  Broker: %s:%-35d ║\n", MQTT_BROKER_HOST, MQTT_BROKER_PORT);
  printf("╚══════════════════════════════════════════════════════════╝\n\n");

  while (1) {
    uint32_t now = HAL_GetTick();

    /* ==================== RECONNECTION ==================== */
    if (!connected) {
      if (now - last_reconnect_attempt < RECONNECT_DELAY_MS) {
        HAL_Delay(100);
        continue;
      }

      last_reconnect_attempt = now;
      reconnect_count++;

      printf("\n[MQTT] ═══ Reconnect #%lu ═══\n", reconnect_count);
      printf("[MQTT] Cleanup...\n");
      mqtt_net_disconnect(&mqtt_network);
      HAL_Delay(500);

      // Reset ALL state
      g_consecutive_yield_failures = 0;
      g_consecutive_telemetry_failures = 0;
      g_telemetry_flow_paused = false;
      g_state_update_pending = false;
      g_total_flow_control_cycles = 0;
      g_max_yield_gap = 0;

      printf("[MQTT] Connecting...\n");
      if (mqtt_connect_broker() != 0) {
        printf("[MQTT] ✗ Failed\n");
        continue;
      }

      printf("[MQTT] Subscribing...\n");
      if (mqtt_subscribe_commands() != 0) {
        printf("[MQTT] ✗ Subscribe failed\n");
        mqtt_net_disconnect(&mqtt_network);
        HAL_Delay(500);
        continue;
      }

      printf("[MQTT] Publishing status...\n");
      {
        MQTTMessage msg;
        char *status_payload = "{\"online\":true}";
        msg.payload = status_payload;
        msg.payloadlen = strlen(status_payload);
        msg.qos = QOS1;
        msg.retained = 1;
        if (MQTTPublish(&mqtt_client, TOPIC_STATUS, &msg) != 0) {
          printf("[MQTT] ✗ Status failed\n");
          mqtt_net_disconnect(&mqtt_network);
          HAL_Delay(500);
          continue;
        }
      }

      publish_state();

      connected = 1;
      last_telemetry_publish = now;
      g_last_yield_time = now;
      g_last_successful_publish = now;

      printf("[MQTT] ✓✓✓ ONLINE #%lu ✓✓✓\n\n", reconnect_count);

      // Blink LED 3x
      for (int i = 0; i < 3; i++) {
        BSP_LED_On(LED6);
        HAL_Delay(100);
        BSP_LED_Off(LED6);
        HAL_Delay(100);
      }

      continue;
    }

    /* ==================== CIRCUIT BREAKER (Zombie Detection)
     * ==================== */
    if (connected) {
      // Watchdog 1: Stuck in flow control oscillation
      if (g_total_flow_control_cycles > MAX_FLOW_CONTROL_CYCLES) {
        printf("\n[WATCHDOG] Stuck in flow control (%lu cycles)\n",
               g_total_flow_control_cycles);
        mqtt_net_disconnect(&mqtt_network);
        connected = 0;
        for (int i = 0; i < 5; i++) {
          BSP_LED_Toggle(LED6);
          HAL_Delay(50);
        }
        continue;
      }

      // Watchdog 2: No successful publish for too long
      if (g_total_telemetry_publishes > 0 &&
          (now - g_last_successful_publish) > NO_PUBLISH_TIMEOUT_MS) {
        printf("\n[WATCHDOG] No publish for %lums\n",
               (now - g_last_successful_publish));
        mqtt_net_disconnect(&mqtt_network);
        connected = 0;
        for (int i = 0; i < 5; i++) {
          BSP_LED_Toggle(LED6);
          HAL_Delay(50);
        }
        continue;
      }

      // Watchdog 3: Success rate too low
      if (g_total_telemetry_publishes > 100) {
        float success_rate =
            100.0f *
            (g_total_telemetry_publishes - g_failed_telemetry_publishes) /
            g_total_telemetry_publishes;
        if (success_rate < MIN_SUCCESS_RATE_PERCENT) {
          printf("\n[WATCHDOG] Success rate %.0f%% < %d%%\n", success_rate,
                 MIN_SUCCESS_RATE_PERCENT);
          mqtt_net_disconnect(&mqtt_network);
          connected = 0;
          for (int i = 0; i < 5; i++) {
            BSP_LED_Toggle(LED6);
            HAL_Delay(50);
          }
          continue;
        }
      }

      // Watchdog 4: Yield gap too large
      uint32_t current_gap = now - g_last_yield_time;
      if (current_gap > 2000) {
        printf("\n[WATCHDOG] Yield gap %lums\n", current_gap);
        mqtt_net_disconnect(&mqtt_network);
        connected = 0;
        for (int i = 0; i < 5; i++) {
          BSP_LED_Toggle(LED6);
          HAL_Delay(50);
        }
        continue;
      }
    }

    /* ==================== MQTT KEEPALIVE ==================== */
    if (connected) {
      int yield_result = MQTTYield(&mqtt_client, 10);

      uint32_t yield_gap = now - g_last_yield_time;
      if (yield_gap > g_max_yield_gap) {
        g_max_yield_gap = yield_gap;
      }
      g_last_yield_time = now;

      if (yield_result < 0) {
        g_consecutive_yield_failures++;
        printf("[MQTT] Yield fail (%d) #%lu gap=%lums\n", yield_result,
               g_consecutive_yield_failures, yield_gap);

        if (g_consecutive_yield_failures >= MAX_YIELD_FAILURES) {
          printf("\n[MQTT] ✗✗✗ CONNECTION LOST ✗✗✗\n");
          mqtt_net_disconnect(&mqtt_network);
          connected = 0;
          for (int i = 0; i < 5; i++) {
            BSP_LED_Toggle(LED6);
            HAL_Delay(50);
          }
          continue;
        }
      } else {
        g_consecutive_yield_failures = 0;
      }
    }

    /* ==================== FLUSH COALESCED TELEMETRY (attempt)
     * ==================== */
    if (connected && g_telemetry_pending) {
      uint32_t now2 = HAL_GetTick();
      if ((now2 - g_last_telemetry_send_time) >= g_publish_interval_ms) {
        /* Attempt to publish latest payload if flow control allows */
        if (telemetry_flow_control_check()) {
          int fres = publish_telemetry_fast(g_latest_telemetry);
          if (fres == 0) {
            g_telemetry_pending = false;
            g_last_telemetry_send_time = now2;
          } else {
            /* If publish failed, leave g_telemetry_pending true so we retry
             * later (but backoff is active) */
          }
        }
      }
    }

    /* ==================== PENDING STATE UPDATE ==================== */
    if (connected && g_state_update_pending) {
      publish_state();
      g_state_update_pending = false;
    }

    /* ==================== PERIODIC TELEMETRY (coalesce into latest buffer)
     * ==================== */
    if (connected && (now - last_telemetry_publish) >= g_publish_interval_ms) {
      last_telemetry_publish = now;

      webserver_temp_sensor_read(&temperature);
      webserver_humid_sensor_read(&humidity);
      webserver_press_sensor_read(&pressure);

      uint32_t adc_values[6] = {0};
      Custom_ADC_Read_All(adc_values, 6);

      /* Script Execution */
      ScriptInputs s_in = {
          .temp = temperature,
          .humid = humidity,
          .press = pressure,
          .adc = { (float)adc_values[0], (float)adc_values[1], (float)adc_values[2],
                   (float)adc_values[3], (float)adc_values[4], (float)adc_values[5] }
      };
      ScriptOutputs s_out = {
          .dac1 = Custom_DAC_Get_Value(1),
          .dac2 = Custom_DAC_Get_Value(2),
          .led6 = (BSP_LED_GetState(LED6) != 0)
      };
      
      script_execute(&s_in, &s_out);
      
      if (s_out.outputs_changed) {
          Custom_DAC_Set_Value(1, s_out.dac1);
          Custom_DAC_Set_Value(2, s_out.dac2);
          if (s_out.led6) {
              BSP_LED_On(LED6);
          } else {
              BSP_LED_Off(LED6);
          }
          g_state_update_pending = true;
      }

      /* Fill the coalescing buffer; we'll attempt to flush it later */
      snprintf(g_latest_telemetry, sizeof(g_latest_telemetry),
               "{\"board_id\":\"%s\",\"ts\":%lu,\"temp\":%.1f,\"humid\":%.1f,"
               "\"press\":%.1f,\"adc\":[%lu,%lu,%lu,%lu,%lu,%lu]}",
               MQTT_CLIENT_ID, now, temperature, humidity, pressure,
               adc_values[0], adc_values[1], adc_values[2], adc_values[3],
               adc_values[4], adc_values[5]);

      /* Mark pending: only the latest is kept */
      g_telemetry_pending = true;
    }

    /* ==================== PERIODIC STATS ==================== */
    if (connected && (now - last_stats_print) >= 10000) {
      last_stats_print = now;

      float telem_success =
          (g_total_telemetry_publishes > 0)
              ? (100.0f *
                 (g_total_telemetry_publishes - g_failed_telemetry_publishes) /
                 g_total_telemetry_publishes)
              : 100.0f;

      float state_success =
          (g_total_state_publishes > 0)
              ? (100.0f * (g_total_state_publishes - g_failed_state_publishes) /
                 g_total_state_publishes)
              : 100.0f;

      printf("[STATS] T:%lu(%.0f%%) S:%lu(%.0f%%) Gap:%lums FC:%lu RC:%lu\n",
             g_total_telemetry_publishes, telem_success,
             g_total_state_publishes, state_success, g_max_yield_gap,
             g_total_flow_control_cycles, reconnect_count);

      g_max_yield_gap = 0;
    }
  }
}

uint32_t mqtt_get_publish_interval(void) { return g_publish_interval_ms; }
