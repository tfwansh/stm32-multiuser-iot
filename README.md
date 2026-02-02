# STM32 Multi-User IoT Control System

A real-time, multi-user IoT system for monitoring and controlling STM32 boards. Features optimistic locking, websocket dashboards, and high-frequency telemetry.

## 🚀 Quick Start

1.  **Start Broker**: `mosquitto -c mosquitto/mosquitto.conf`
2.  **Start Bridge**: `cd bridge-server && npm install && npm start`
3.  **Start Dashboard**: Open `dashboard/index.html` in your browser.
4.  **Flash Firmware**: Compile `firmware/` for your STM32U585 board.

## 📂 Project Structure

- `firmware/`: C code for STM32 (MQTT client, sensors, actuators).
- `bridge-server/`: Node.js middleware for locking and command routing.
- `dashboard/`: HTML/JS frontend for user interaction.
- `mosquitto/`: Configs for the MQTT broker.
- `docs/`: Documentation.

## 📚 Documentation

- [Architecture Overview](docs/ARCHITECTURE.md)
- [API Reference](docs/API.md)
- [Deployment Guide](docs/DEPLOYMENT.md)

## ✨ Features

- **Multi-User Sync**: All dashboards update instantly when anyone changes a value.
- **Optimistic Locking**: Prevents conflicts by giving users a temporary 2s exclusive lock.
- **Real-Time Telemetry**: Configurable updates from 10ms to 10s.
- **Presence Detection**: Know immediately when a board goes offline.

## 🛠️ Requirements

- **STM32 Hardware**: B-U585I-IOT02A (or compatible).
- **Node.js**: v20+.
- **Mosquitto**: v2.0+ (with WebSocket support enabled).

## 📄 License
MIT
