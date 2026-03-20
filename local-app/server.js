const aedes = require('aedes')();
const net = require('net');
const express = require('express');
const http = require('http');
const path = require('path');
const ws = require('websocket-stream');

const HTTP_PORT = 3000;
const MQTT_PORT = 1883;
const WS_PORT = 8083; // Websocket port must match the client config

const connectedBoards = new Set();

// 1. Setup Express app serving static files from public directory
const app = express();
app.use(express.static(path.join(__dirname, 'public')));
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

app.get('/api/boards', (req, res) => {
    res.json(Array.from(connectedBoards));
});

app.post('/api/stop', (req, res) => {
    console.log('[WEB] Shutdown requested from UI. Stopping server...');
    res.json({ status: 'stopping' });
    setTimeout(() => {
        process.exit(0);
    }, 500);
});

const httpServer = http.createServer(app);

// 2. Setup embedded MQTT broker over TCP (for STM32 module)
const mqttServer = net.createServer(aedes.handle);

mqttServer.listen(MQTT_PORT, () => {
    console.log(`[MQTT] Local broker listening on TCP port ${MQTT_PORT}`);
});

// 3. Setup embedded MQTT broker over WebSocket (for Web App dashboard)
const wss = http.createServer();
ws.createServer({ server: wss }, aedes.handle);

wss.listen(WS_PORT, () => {
    console.log(`[MQTT-WS] Web UI broker listening on port ${WS_PORT}`);
});

// Debugging for Aedes
aedes.on('client', (client) => {
    console.log(`[MQTT] Client Connected: \x1b[33m${(client ? client.id : client)}\x1b[0m`);
    if (client && client.id.startsWith('stm32-')) {
        connectedBoards.add(client.id);
    }
});

aedes.on('clientDisconnect', (client) => {
    console.log(`[MQTT] Client Disconnected: \x1b[31m${(client ? client.id : client)}\x1b[0m`);
    if (client && client.id.startsWith('stm32-')) {
        connectedBoards.delete(client.id);
    }
});

aedes.on('publish', async (packet, client) => {
    if (client) {
        // console.log(`[MQTT] Publish by ${client.id} to topic ${packet.topic}`);
    }
});

// 4. Start the HTTP Express App server
httpServer.listen(HTTP_PORT, () => {
    console.log(`[WEB] Local App Server lies on http://localhost:${HTTP_PORT}`);
});
