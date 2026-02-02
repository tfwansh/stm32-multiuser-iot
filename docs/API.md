# API Reference

This document details the HTTP API provided by the Bridge Server and the MQTT Message Schema used by the system.

## 🌐 HTTP API
**Base URL**: `http://localhost:3000` (default)

### 1. Health Check
Checks the status of the bridge server and its connection to the broker.
- **Endpoint**: `GET /health`
- **Response**:
  ```json
  {
    "status": "ok",
    "mqtt": "connected",
    "statistics": {
      "commandsProcessed": 120,
      "commandsRejected": 2,
      "locksGranted": 45,
      "locksRejected": 5,
      "activeLocks": 1,
      "queueLength": 0,
      "cachedBoards": 1,
      "uptime": 3600
    },
    "timestamp": "2026-02-02T10:00:00.000Z"
  }
  ```

### 2. Get Board State
Retrieve the last known state of a board (cached).
- **Endpoint**: `GET /api/board/:boardId/state`
- **Params**:
    - `boardId`: e.g., `stm32-01`
- **Response**:
  ```json
  {
    "board_id": "stm32-01",
    "online": true,
    "ts": 123456789,
    "dac": { "dac1": 2048, "dac2": 0 },
    "actuators": { "led6": true },
    "last_controlled_by": "UserA",
    "last_updated": 1700012345678
  }
  ```

### 3. Get Lock Status
Check if a board is currently locked.
- **Endpoint**: `GET /api/board/:boardId/lock`
- **Response**:
  ```json
  {
    "board_id": "stm32-01",
    "locked": true,
    "owner": "UserA"
  }
  ```

---

## 📡 MQTT Topic Schema

The system uses specific topics for communication. Wildcards (`+`, `#`) are used for subscriptions.

### Dashboard Topics

| Topic | Access | Description |
| :--- | :--- | :--- |
| `dashboard/{userId}/command` | Pub (User)<br>Sub (Bridge) | User sends commands here. <br>**Payload**: `{"board_id": "...", "cmd": "...", "value": ...}` |
| `dashboard/{userId}/notification` | Sub (User)<br>Pub (Bridge) | Bridge sends ack/error here. <br>**Payload**: `{"type": "error|success", "message": "..."}` |

### STM32 Topics

| Topic | Access | Description |
| :--- | :--- | :--- |
| `stm32/{boardId}/commands` | Sub (STM32)<br>Pub (Bridge) | Validated commands forwarding. <br>**Payload**: `{"cmd": "...", "value": ..., "user_id": "..."}` |
| `stm32/{boardId}/telemetry` | Pub (STM32)<br>Sub (Dash) | High-speed sensor data (QoS 0). <br>**Payload**: `{"temp": 24.5, "adc": [...]}` |
| `stm32/{boardId}/state` | Pub (STM32)<br>Sub (Dash/Bridge) | Authoritative state (Retained, QoS 0). <br>**Payload**: `{"dac": {...}, "actuators": {...}}` |
| `stm32/{boardId}/status` | Pub (STM32)<br>Sub (Dash/Bridge) | LWT Online/Offline status. <br>**Payload**: `{"online": true|false}` |

---

## 📝 Command Payloads

### Supported Commands (`cmd`)

- `DAC1`: Set DAC Channel 1 (Value: 0-4095)
- `DAC2`: Set DAC Channel 2 (Value: 0-4095)
- `LED6`: Set Red LED (Value: boolean or 0/1)
- `LATENCY`: Set Telemetry Interval (Value: ms, 10-10000)

### Notifications

**Error Example (Locked):**
```json
{
  "type": "error",
  "error": "LOCKED",
  "message": "Board controlled by UserB",
  "owner": "UserB",
  "retry_after": 1500,
  "board_id": "stm32-01"
}
```

**Success Example:**
```json
{
  "type": "success",
  "message": "Command sent",
  "board_id": "stm32-01",
  "cmd": "DAC1",
  "value": 2048
}
```
