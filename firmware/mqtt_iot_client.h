/**
 ******************************************************************************
 * @file    mqtt_iot_client.h
 * @brief   Multi-User IoT Control System - STM32 Client Header
 * @author  Antigravity
 * @date    Feb 2, 2026
 * @version 3.0.0 (Multi-User Architecture)
 ******************************************************************************
 */

#ifndef MQTT_IOT_CLIENT_H
#define MQTT_IOT_CLIENT_H

#ifdef __cplusplus
extern "C" {
#endif

#include <stdint.h>

/* ==================== CONFIG ==================== */
#define MQTT_BROKER_HOST "172.20.10.14"
#define MQTT_BROKER_PORT 1883
#define MQTT_CLIENT_ID "stm32-01" // Must match dashboard selection

/* Topic Templates (board_id injected at runtime) */
#define TOPIC_TELEMETRY "stm32/" MQTT_CLIENT_ID "/telemetry"
#define TOPIC_COMMANDS "stm32/" MQTT_CLIENT_ID "/commands"
#define TOPIC_SCRIPT "stm32/" MQTT_CLIENT_ID "/script"
#define TOPIC_STATE "stm32/" MQTT_CLIENT_ID "/state"
#define TOPIC_STATUS "stm32/" MQTT_CLIENT_ID "/status"

/* Timing */
#define MQTT_KEEPALIVE 300 // 5 minutes (stable for high-freq telemetry)
#define DEFAULT_PUBLISH_INTERVAL_MS 100 // 100ms default (10 Hz)
#define MIN_PUBLISH_INTERVAL_MS 10      // User can set 10ms - 10s
#define MAX_PUBLISH_INTERVAL_MS 10000

/* Buffer Sizes (CRITICAL for stability) */
#define MQTT_SEND_BUFFER_SIZE 8192
#define MQTT_READ_BUFFER_SIZE 8192

/* Network Retry */
#define RECONNECT_DELAY_MS 5000
#define MAX_CONSECUTIVE_FAILURES 3

/* ==================== PUBLIC API ==================== */

/**
 * @brief Main MQTT loop (never returns)
 * Call from main() after HAL_Init() and network setup
 */
void mqtt_iot_client_run(void);

/**
 * @brief Publish current actuator state (retained)
 * Call after any actuator change to sync all dashboards
 */
void publish_state(void);

/**
 * @brief Get current telemetry publish interval
 * @return Interval in milliseconds
 */
uint32_t mqtt_get_publish_interval(void);

#ifdef __cplusplus
}
#endif

#endif /* MQTT_IOT_CLIENT_H */
