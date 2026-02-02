# STM32 Multi-User IoT Control System - Architecture Documentation

**Version:** 3.0  
**Author:** Antigravity  
**Date:** February 2, 2026

---

## Table of Contents

1. [Overview](#overview)
2. [System Architecture](#system-architecture)
3. [Component Interaction](#component-interaction)
4. [Data Flow](#data-flow)
5. [Conflict Resolution](#conflict-resolution)
6. [Topic Schema](#topic-schema)
7. [Message Formats](#message-formats)
8. [Security Considerations](#security-considerations)

---

## Overview

This is a **multi-user real-time IoT control system** that allows multiple dashboard users to simultaneously monitor and control STM32 development boards through MQTT messaging with optimistic locking to prevent command conflicts.

### Key Features

- ✅ **Real-time state synchronization** across all connected dashboards
- ✅ **Optimistic locking** with 2-second exclusive control lease
- ✅ **Retained state messages** for instant dashboard initialization
- ✅ **High-frequency telemetry** (10ms - 10s configurable)
- ✅ **Presence detection** via MQTT Last Will and Testament (LWT)
- ✅ **User attribution** for audit trails

---

## System Architecture

```

┌─────────────────────────────────────────────────────────────────┐
│                      MQTT Broker (Mosquitto)                    │
│                     Port 1883 (TCP) / 8083 (WS)                 │
└───────────┬─────────────────────────────────────┬───────────────┘
│                                     │
│                                     │
┌───────▼────────┐                   ┌────────▼─────────┐
│  Bridge Server │                   │  STM32 Firmware  │
│   (Node.js)    │                   │   (Paho MQTT)    │
│                │                   │                  │
│ - Command Queue│◄──────MQTT────────┤ - Telemetry Pub  │
│ - Lock Manager │                   │ - State Pub      │
│ - Validation   │                   │ - Command Sub    │
└────────▲───────┘                   └──────────────────┘
│
│ WS/MQTT
│
┌────────┴────────┐
│   Dashboards    │
│  (Web Browsers) │
│                 │
│ User A, User B  │
│ User C, etc.    │
│                 │
└─────────────────┘

```

### Components

#### 1. **STM32 Firmware** (`mqtt_iot_client.c`)
- Publishes telemetry at configurable intervals (10ms - 10s)
- Publishes authoritative state (retained) on every actuator change
- Subscribes to validated commands from bridge server
- Implements retry logic for reliable packet delivery

#### 2. **Bridge Server** (`server.js`)
- Receives raw commands from all dashboard users
- Implements optimistic locking (2-second lease per user)
- Validates and serializes commands in FIFO queue
- Forwards validated commands to appropriate STM32 board
- Sends notifications (errors, confirmations) to users

#### 3. **Dashboard** (`dashboard.js`)
- Subscribes to board state (retained) for instant initialization
- Subscribes to telemetry stream for live sensor data
- Sends commands through personal command topic
- Displays lock status and disables controls when locked
- Shows real-time charts and toast notifications

#### 4. **MQTT Broker** (Mosquitto)
- Routes messages between all components
- Stores retained messages (state, status)
- Handles Last Will and Testament (LWT) for presence
- Provides WebSocket endpoint for browsers

---

## Component Interaction

### Startup Sequence

```

1. STM32 boots → connects to broker → publishes LWT
2. Bridge server starts → subscribes to dashboard/+/command
3. Dashboard loads → user enters username → connects to broker
4. Dashboard subscribes to stm32/{board_id}/state (gets retained state immediately)
5. User sees current DAC/LED values without waiting
```

### Command Flow (Happy Path)

```

User A changes DAC1 to 2048:

1. Dashboard publishes: dashboard/userA/command
{
"board_id": "stm32-01",
"cmd": "DAC1",
"value": 2048
}
2. Bridge server receives → checks lock (none) → grants to userA
3. Bridge publishes: stm32/stm32-01/commands
{
"cmd": "DAC1",
"value": 2048,
"user_id": "userA"
}
4. STM32 receives → applies DAC1=2048 → publishes state
5. STM32 publishes (retained): stm32/stm32-01/state
{
"dac": {"dac1": 2048, "dac2": 0},
"last_controlled_by": "userA",
...
}
6. User B's dashboard receives state update → slider moves to 2048
```

### Command Flow (Lock Conflict)

```

User A changed DAC1 500ms ago (lock active):

1. User B tries to change LED6
2. Bridge receives command → checks lock → userA owns it (1500ms remaining)
3. Bridge publishes: dashboard/userB/notification
{
"type": "error",
"error": "LOCKED",
"owner": "userA",
"retry_after": 1500
}
4. User B's dashboard shows toast: "Board locked by userA"
Controls disabled for 1.5 seconds
```

---

## Data Flow

### Telemetry Stream (High Frequency)

```

STM32 → stm32/{board_id}/telemetry (QoS 0, NOT retained)
{
"board_id": "stm32-01",
"ts": 123456789,
"temp": 24.5,
"humid": 45.2,
"press": 1013.2,
"adc":
}

Frequency: 10ms - 10s (user-configurable via LATENCY command)
QoS: 0 (best-effort, lossy is acceptable for high-freq data)

```

### State Updates (On Change)

```

STM32 → stm32/{board_id}/state (QoS 0, RETAINED)
{
"board_id": "stm32-01",
"online": true,
"ts": 123456789,
"uptime_ms": 60000,
"dac": {
"dac1": 2048,
"dac2": 1024
},
"actuators": {
"led6": true
},
"latency_ms": 100,
"fw": "v3.0.0-multiuser",
"last_controlled_by": "userA"
}

Triggered by: Any actuator change (DAC, LED, LATENCY)
Retained: YES (critical for new dashboards)

```
