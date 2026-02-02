# Deployment Guide

This guide covers how to deploy the STM32 Multi-User IoT System in different environments.

## 🏠 Local Development

The easiest way to run the system for development.

### Prerequisites
- Node.js (v20+)
- Mosquitto MQTT Broker
- ARM GCC Toolchain (to compile firmware)

### Steps
1.  **MQTT Broker**:
    ```bash
    # Run from project root
    mosquitto -c mosquitto/mosquitto.conf
    ```
2.  **Bridge Server**:
    ```bash
    cd bridge-server
    npm install
    cp .env.example .env
    # Edit .env if needed
    npm run dev
    ```
3.  **Dashboard**:
    - Serve the `dashboard` directory using any static file server (e.g., `npx serve dashboard`).
    - Or simply open `dashboard/index.html` in your browser.

---

## 🐳 Docker Deployment (Recommended for Production)

You can containerize the bridge server and broker for easy deployment.

### 1. Dockerfile for Bridge Server
Create `bridge-server/Dockerfile`:
```dockerfile
FROM node:20-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --only=production
COPY . .
EXPOSE 3000
CMD ["node", "server.js"]
```

### 2. Docker Compose
Create `docker-compose.yml` in the root:
```yaml
version: '3.8'
services:
  mosquitto:
    image: eclipse-mosquitto:2.0
    ports:
      - "1883:1883"
      - "8083:8083"
    volumes:
      - ./mosquitto/mosquitto.conf:/mosquitto/config/mosquitto.conf
      - ./mosquitto/data:/mosquitto/data
      - ./mosquitto/log:/mosquitto/log

  bridge-server:
    build: ./bridge-server
    environment:
      - MQTT_BROKER_HOST=mosquitto
      - MQTT_BROKER_PORT=1883
      - HTTP_PORT=3000
    depends_on:
      - mosquitto
    ports:
      - "3000:3000"
```

### 3. Run
```bash
docker-compose up -d
```

---

## ☁️ Cloud Deployment (AWS/Azure/DigitalOcean)

### MQTT Broker
- **Option A (Self-hosted)**: Deploy the Docker stack above to a VPS (EC2, Droplet).
- **Option B (Managed)**: Use AWS IoT Core or HiveMQ Cloud.
    - *Note*: You will need to update `mosquitto.conf` (bridge mode) or point the Bridge Server and STM32 directly to the managed broker URL.

### Bridge Server
- Deploy to any Node.js compatible platform (Heroku, Railway, AWS ECS).
- Ensure environment variables (`MQTT_BROKER_HOST`, etc.) are set correctly.

### Dashboard
- Host as a static site (Vercel, Netlify, S3 + CloudFront).
- **Critical**: The dashboard connects via WebSocket (`ws://` or `wss://`). If hosting via HTTPS, you **MUST** use Secure WebSockets (`wss://`) and your broker must have a valid SSL certificate.

---

## 🔒 Security Checklist for Production

1.  **Enable Authentication**:
    - Uncomment `password_file` in `mosquitto.conf`.
    - Generate a password file using `mosquitto_passwd`.
    - Update `bridge-server` env vars with username/password.
    - Prompt users for credentials in the Dashboard.
2.  **Enable SSL/TLS**:
    - Use `wss://` (port 8084/443) for Dashboards.
    - Use MQTTS (port 8883) for Firmware.
    - Obtain certificates (Let's Encrypt) and configure Mosquitto.
3.  **Firewall**:
    - Only expose ports 8083 (WS), 1883 (MQTT), and 3000 (HTTP API) if necessary.
    - Ideally, keep port 1883 internal if Bridge and Broker are on the same private network, letting only STM32s connect via VPN or strict IP allowlisting.
