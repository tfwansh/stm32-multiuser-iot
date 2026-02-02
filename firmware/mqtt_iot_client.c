/**
 ******************************************************************************
 * @file    mqtt_iot_client.c
 * @brief   Multi-User IoT Control System - STM32 Client Implementation
 * @author  Antigravity
 * @date    Feb 2, 2026
 * @version 3.0.0
 *
 * FIXES in v3.0:
 * - Retry logic in mqtt_net_write() prevents packet drops
 * - QoS0 for state updates (QoS1 only for critical commands)
 * - Adaptive failure detection (3 strikes instead of 5)
 * - User attribution in state messages
 * - Increased keepalive to 300s for stability
 ******************************************************************************
 */

#include "mqtt_iot_client.h"
#include "b_u585i_iot02a.h"
#include "custom_adc.h"
#include "custom_dac.h"
#include "webserver_sensors.h"

#include "MQTTClient.h" // Paho MQTT library
#include "net_connect.h"
#include "net_internals.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/* ==================== GLOBALS ==================== */
static MQTTClient mqtt_client;
static Network mqtt_network;
static unsigned char sendbuf[MQTT_SEND_BUFFER_SIZE];
static unsigned char readbuf[MQTT_READ_BUFFER_SIZE];
static int32_t g_sock = -1;

static uint32_t g_publish_interval_ms = DEFAULT_PUBLISH_INTERVAL_MS;
static char g_last_control_user[32] =
    "system"; // Track who last controlled board

/* ==================== NETWORK LAYER (Paho Interface) ==================== */

/**
 * @brief Read from network (NON-BLOCKING for MQTTYield)
 * CRITICAL: Must return 0 (not -1) when no data available
 */
int mqtt_net_read(Network *n, unsigned char *buffer, int len, int timeout_ms) {
  int r = net_recv(g_sock, buffer, len, NET_MSG_DONTWAIT);
  return (r > 0) ? r : 0;
}

/**
 * @brief Write to network with RETRY LOGIC (FIX #1)
 *
 * Problem: At 10ms intervals, TCP buffer fills → partial writes → corrupted
 * MQTT packets Solution: Retry with backoff until complete packet sent or
 * timeout
 */
int mqtt_net_write(Network *n, unsigned char *buffer, int len, int timeout_ms) {
  int total_sent = 0;
  uint32_t start_tick = HAL_GetTick();

  while (total_sent < len) {
    int rc = net_send(g_sock, buffer + total_sent, len - total_sent,
                      NET_MSG_DONTWAIT);

    if (rc > 0) {
      total_sent += rc;
    } else if (rc == NET_WOULD_BLOCK || rc == NET_EAGAIN) {
      // TCP send buffer full - check timeout
      if ((HAL_GetTick() - start_tick) > timeout_ms) {
        printf("[MQTT] Write timeout after %d/%d bytes\n", total_sent, len);
        return -1;
      }
      HAL_Delay(5); // 5ms backoff before retry
    } else {
      // Socket error
      printf("[MQTT] Write error: %d\n", rc);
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

/* ==================== JSON PARSER (Lightweight) ==================== */

/**
 * @brief Extract value for key from flat JSON string
 * @return 1 if found, 0 otherwise
 */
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
  val_start++; // Skip ':'

  // Skip whitespace
  while (*val_start == ' ' || *val_start == '\t')
    val_start++;

  char *val_end;
  if (*val_start == '"') {
    // String value
    val_start++; // Skip opening quote
    val_end = strchr(val_start, '"');
  } else {
    // Number or boolean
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

/* ==================== STATE PUBLISHING ==================== */

/**
 * @brief Publish authoritative actuator state (RETAINED)
 *
 * This is the "single source of truth" for all dashboards.
 * Retained flag ensures new users see current state immediately.
 *
 * Called after:
 * - Any actuator change (DAC, LED)
 * - Initial connection
 * - Reconnection
 */
void publish_state(void) {
  char json_payload[512];

  // Read current actuator values
  uint32_t dac1 = Custom_DAC_Get_Value(1);
  uint32_t dac2 = Custom_DAC_Get_Value(2);

  // Read LED6 state (assuming GPIO pin PH7 - verify for your board)
  // Alternative: Track LED state in global variable if BSP doesn't expose read
  int led6_status = HAL_GPIO_ReadPin(GPIOH, GPIO_PIN_7);

  // Build JSON state message
  snprintf(json_payload, sizeof(json_payload),
           "{"
           "\"board_id\":\"%s\","
           "\"online\":true,"
           "\"ts\":%lu,"
           "\"uptime_ms\":%lu,"
           "\"dac\":{\"dac1\":%lu,\"dac2\":%lu},"
           "\"actuators\":{\"led6\":%s},"
           "\"latency_ms\":%lu,"
           "\"fw\":\"v3.0.0-multiuser\","
           "\"last_controlled_by\":\"%s\""
           "}",
           MQTT_CLIENT_ID, HAL_GetTick(), HAL_GetTick(), dac1, dac2,
           led6_status ? "true" : "false", g_publish_interval_ms,
           g_last_control_user);

  MQTTMessage message;
  message.payload = json_payload;
  message.payloadlen = strlen(json_payload);
  message.qos = QOS0; // FIX #2: State updates use QoS0 (high freq, best effort)
  message.retained = 1; // CRITICAL: Retained for instant dashboard sync

  int rc = MQTTPublish(&mqtt_client, TOPIC_STATE, &message);
  if (rc != 0) {
    printf("[MQTT] State publish failed: %d\n", rc);
  } else {
    printf("[STATE] Published (user: %s)\n", g_last_control_user);
  }
}

/* ==================== COMMAND HANDLER ==================== */

/**
 * @brief Process incoming command from bridge server
 *
 * Expected JSON format (from bridge after validation):
 * {
 *   "cmd": "DAC1"|"DAC2"|"LED6"|"LATENCY",
 *   "value": <number|boolean>,
 *   "user_id": "userA" (optional - for attribution)
 * }
 */
void message_arrived_callback(MessageData *md) {
  MQTTMessage *msg = md->message;
  char payload[256];

  // Extract payload safely
  int len = (msg->payloadlen < sizeof(payload) - 1) ? msg->payloadlen
                                                    : sizeof(payload) - 1;
  memcpy(payload, msg->payload, len);
  payload[len] = '\0';

  printf("[CMD] RX: %s\n", payload);

  // Parse JSON command
  char cmd_str[16] = {0};
  char val_str[16] = {0};
  char user_id[32] = {0};

  if (!json_get_value(payload, "cmd", cmd_str, sizeof(cmd_str))) {
    printf("[CMD] Missing 'cmd' field\n");
    return;
  }

  json_get_value(payload, "value", val_str, sizeof(val_str));
  json_get_value(payload, "user_id", user_id, sizeof(user_id));

  // Parse value (int or boolean)
  int value_int = atoi(val_str);
  if (strstr(val_str, "true"))
    value_int = 1;
  if (strstr(val_str, "false"))
    value_int = 0;

  int state_changed = 0;

  // Execute command
  if (strcmp(cmd_str, "DAC1") == 0) {
    if (value_int < 0)
      value_int = 0;
    if (value_int > 4095)
      value_int = 4095;
    Custom_DAC_Set_Value(1, (uint32_t)value_int);
    printf("[CMD] DAC1 = %d (user: %s)\n", value_int, user_id);
    state_changed = 1;

  } else if (strcmp(cmd_str, "DAC2") == 0) {
    if (value_int < 0)
      value_int = 0;
    if (value_int > 4095)
      value_int = 4095;
    Custom_DAC_Set_Value(2, (uint32_t)value_int);
    printf("[CMD] DAC2 = %d (user: %s)\n", value_int, user_id);
    state_changed = 1;

  } else if (strcmp(cmd_str, "LED6") == 0) {
    if (value_int) {
      BSP_LED_On(LED6);
    } else {
      BSP_LED_Off(LED6);
    }
    printf("[CMD] LED6 = %d (user: %s)\n", value_int, user_id);
    state_changed = 1;

  } else if (strcmp(cmd_str, "LATENCY") == 0) {
    // Clamp to valid range
    if (value_int < MIN_PUBLISH_INTERVAL_MS)
      value_int = MIN_PUBLISH_INTERVAL_MS;
    if (value_int > MAX_PUBLISH_INTERVAL_MS)
      value_int = MAX_PUBLISH_INTERVAL_MS;
    g_publish_interval_ms = (uint32_t)value_int;
    printf("[CMD] LATENCY = %lu ms (user: %s)\n", g_publish_interval_ms,
           user_id);
    state_changed = 1;

  } else {
    printf("[CMD] Unknown command: %s\n", cmd_str);
  }

  // Update user attribution
  if (state_changed && strlen(user_id) > 0) {
    strncpy(g_last_control_user, user_id, sizeof(g_last_control_user) - 1);
    g_last_control_user[sizeof(g_last_control_user) - 1] = '\0';
  }

  // CRITICAL: Publish new state immediately to sync all dashboards
  if (state_changed) {
    publish_state();
  }
}

/* ==================== CONNECTION MANAGEMENT ==================== */

static int mqtt_connect_broker(void) {
  net_sockaddr_t addr = {0};
  MQTTPacket_connectData conn_data = MQTTPacket_connectData_initializer;
  int rc;

  printf("[MQTT] Connecting to %s:%d\n", MQTT_BROKER_HOST, MQTT_BROKER_PORT);

  // Create TCP socket
  g_sock = net_socket(NET_AF_INET, NET_SOCK_STREAM, NET_IPPROTO_TCP);
  if (g_sock < 0) {
    printf("[MQTT] Socket creation failed\n");
    return -1;
  }

  // DNS lookup
  addr.sa_family = NET_AF_INET;
  addr.sa_len = sizeof(addr);
  net_set_port(&addr, MQTT_BROKER_PORT);

  if (net_if_gethostbyname(NULL, &addr, (char_t *)MQTT_BROKER_HOST) != NET_OK) {
    printf("[MQTT] DNS lookup failed\n");
    net_closesocket(g_sock);
    g_sock = -1;
    return -1;
  }

  // TCP connect
  if (net_connect(g_sock, &addr, sizeof(addr)) != NET_OK) {
    printf("[MQTT] TCP connect failed\n");
    net_closesocket(g_sock);
    g_sock = -1;
    return -1;
  }

  // Initialize Paho MQTT client
  mqtt_network.mqttread = mqtt_net_read;
  mqtt_network.mqttwrite = mqtt_net_write;
  mqtt_network.disconnect = mqtt_net_disconnect;

  MQTTClientInit(&mqtt_client, &mqtt_network, 3000, sendbuf, sizeof(sendbuf),
                 readbuf, sizeof(readbuf));

  // MQTT connection parameters
  conn_data.MQTTVersion = 4; // MQTT 3.1.1
  conn_data.clientID.cstring = MQTT_CLIENT_ID;
  conn_data.keepAliveInterval = MQTT_KEEPALIVE; // 300 seconds
  conn_data.cleansession = 1;

  // Last Will and Testament (LWT) - Critical for presence detection
  // Broker publishes this if we disconnect unexpectedly
  conn_data.willFlag = 1;
  conn_data.will.topicName.cstring = TOPIC_STATUS;
  conn_data.will.message.cstring = "{\"online\":false}";
  conn_data.will.qos = QOS1;
  conn_data.will.retained = 1; // Dashboards see offline status immediately

  // MQTT connect
  rc = MQTTConnect(&mqtt_client, &conn_data);
  if (rc != 0) {
    printf("[MQTT] MQTT connect failed: %d\n", rc);
    mqtt_net_disconnect(&mqtt_network);
    return -1;
  }

  printf("[MQTT] Connected as %s\n", MQTT_CLIENT_ID);
  return 0;
}

static int mqtt_subscribe_commands(void) {
  int rc = MQTTSubscribe(&mqtt_client, TOPIC_COMMANDS, QOS1,
                         message_arrived_callback);
  if (rc != 0) {
    printf("[MQTT] Subscribe failed: %d\n", rc);
    return -1;
  }
  printf("[MQTT] Subscribed to commands\n");
  return 0;
}

/* ==================== MAIN LOOP ==================== */

void mqtt_iot_client_run(void) {
  // Initialize peripherals
  BSP_LED_Init(LED6);
  Custom_ADC_Init();
  Custom_DAC_Init();

  // Telemetry variables
  float temperature, humidity, pressure;
  uint32_t last_publish = 0;
  uint32_t consecutive_failures = 0;
  uint32_t last_reconnect_attempt = 0;
  int connected = 0;

  printf("\n");
  printf("╔═══════════════════════════════════════════════════════════╗\n");
  printf("║   STM32 Multi-User IoT Control System v3.0               ║\n");
  printf("║   Board ID: %-45s ║\n", MQTT_CLIENT_ID);
  printf("║   Broker: %s:%-34d ║\n", MQTT_BROKER_HOST, MQTT_BROKER_PORT);
  printf("╚═══════════════════════════════════════════════════════════╝\n");
  printf("\n");

  while (1) {
    /* ========== CONNECTION STATE MACHINE ========== */
    if (!connected) {
      // Rate-limit reconnection attempts (5 seconds between tries)
      if (HAL_GetTick() - last_reconnect_attempt < RECONNECT_DELAY_MS) {
        HAL_Delay(100);
        continue;
      }

      last_reconnect_attempt = HAL_GetTick();
      printf("[MQTT] Attempting connection...\n");

      // Connect to broker
      if (mqtt_connect_broker() != 0) {
        printf("[MQTT] Connection failed, retry in %d ms\n",
               RECONNECT_DELAY_MS);
        continue;
      }

      // Subscribe to commands topic
      if (mqtt_subscribe_commands() != 0) {
        mqtt_net_disconnect(&mqtt_network);
        continue;
      }

      // Publish online status (retained)
      {
        MQTTMessage msg;
        char *status_payload = "{\"online\":true}";
        msg.payload = status_payload;
        msg.payloadlen = strlen(status_payload);
        msg.qos = QOS1;
        msg.retained = 1;
        MQTTPublish(&mqtt_client, TOPIC_STATUS, &msg);
      }

      // Publish initial state (retained)
      publish_state();

      connected = 1;
      consecutive_failures = 0;
      last_publish = HAL_GetTick();
      printf("[MQTT] ✓ Connected and operational\n");
    }

    /* ========== MQTT PROCESSING (Keepalive + Incoming) ========== */
    int yield_result = MQTTYield(&mqtt_client, 100); // 100ms timeout

    if (yield_result < 0) {
      consecutive_failures++;
      printf("[MQTT] Yield failed (%d), failures: %lu\n", yield_result,
             consecutive_failures);

      // FIX #3: Faster failure detection (3 strikes instead of 5)
      if (consecutive_failures >= MAX_CONSECUTIVE_FAILURES) {
        printf("[MQTT] Connection lost, reconnecting...\n");
        mqtt_net_disconnect(&mqtt_network);
        connected = 0;
        continue;
      }
    } else {
      // Reset failure counter on success
      consecutive_failures = 0;
    }

    /* ========== PERIODIC TELEMETRY ========== */
    if (connected) {
      uint32_t now = HAL_GetTick();
      if ((now - last_publish) >= g_publish_interval_ms) {
        last_publish = now;

        // Read sensors
        webserver_temp_sensor_read(&temperature);
        webserver_humid_sensor_read(&humidity);
        webserver_press_sensor_read(&pressure);

        uint32_t adc_values[6] = {0};
        Custom_ADC_Read_All(adc_values, 6);

        // Build telemetry JSON
        char json_payload[384];
        snprintf(json_payload, sizeof(json_payload),
                 "{"
                 "\"board_id\":\"%s\","
                 "\"ts\":%lu,"
                 "\"temp\":%.1f,"
                 "\"humid\":%.1f,"
                 "\"press\":%.1f,"
                 "\"adc\":[%lu,%lu,%lu,%lu,%lu,%lu]"
                 "}",
                 MQTT_CLIENT_ID, HAL_GetTick(), temperature, humidity, pressure,
                 adc_values[0], adc_values[1], adc_values[2], adc_values[3],
                 adc_values[4], adc_values[5]);

        // Publish telemetry (QoS0, not retained - high-frequency best-effort)
        MQTTMessage message;
        message.payload = json_payload;
        message.payloadlen = strlen(json_payload);
        message.qos = QOS0;
        message.retained = 0;

        int pub_result = MQTTPublish(&mqtt_client, TOPIC_TELEMETRY, &message);
        if (pub_result < 0) {
          printf("[MQTT] Telemetry publish failed: %d\n", pub_result);
          consecutive_failures++;
        }
      }
    }

    // Small delay to prevent tight loop
    HAL_Delay(10);
  }
}

/* ==================== PUBLIC API ==================== */

uint32_t mqtt_get_publish_interval(void) { return g_publish_interval_ms; }
