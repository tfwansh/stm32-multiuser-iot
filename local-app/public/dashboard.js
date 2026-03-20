/**
 * STM32 Local App Dashboard
 * 
 * Features:
 * - Real-time state synchronization via embedded local MQTT broker
 * - Custom script compilation & deployment
 * - Visual live telemetry charts
 * - Auto-discovery & productized UI
 */

const CONFIG = {
    mqtt: {
        host: window.location.hostname || 'localhost',
        port: 8083, // WebSocket port set in server.js
        protocol: 'ws',
    },
    chart: {
        maxDataPoints: 50,
        updateInterval: 1000,
    }
};

const STATE = {
    client: null,
    connected: false,
    currentBoardId: null,
    currentUserId: null,
    telemetryData: { timestamps: [], temperatures: [] },
    chart: null,
    pending: { dac1: null, dac2: null, latency: null },
};

const DOM = {
    connectionPanel: document.getElementById('connection-panel'),
    scanBoardsBtn: document.getElementById('scan-boards-btn'),
    disconnectBtn: document.getElementById('disconnect-btn'),
    stopServerBtn: document.getElementById('stop-server-btn'),

    boardSelect: document.getElementById('board-select'),
    userInput: document.getElementById('user-input'),
    connectBtn: document.getElementById('connect-btn'),
    connectionStatus: document.getElementById('connection-status'),
    dashboardContent: document.getElementById('dashboard-content'),

    scriptEditor: document.getElementById('script-editor'),
    flashScriptBtn: document.getElementById('flash-script-btn'),
    clearScriptBtn: document.getElementById('clear-script-btn'),
    compilerOutput: document.getElementById('compiler-output'),

    dac1Slider: document.getElementById('dac1-slider'),
    dac1Value: document.getElementById('dac1-value'),
    dac2Slider: document.getElementById('dac2-slider'),
    dac2Value: document.getElementById('dac2-value'),
    led6Toggle: document.getElementById('led6-toggle'),
    latencySlider: document.getElementById('latency-slider'),
    latencyValue: document.getElementById('latency-value'),

    tempValue: document.getElementById('temp-value'),
    humidValue: document.getElementById('humid-value'),
    pressValue: document.getElementById('press-value'),
    adcValues: [
        document.getElementById('adc0-value'), document.getElementById('adc1-value'),
        document.getElementById('adc2-value'), document.getElementById('adc3-value'),
        document.getElementById('adc4-value'), document.getElementById('adc5-value'),
    ],
    tempChart: document.getElementById('temp-chart'),
    toastContainer: document.getElementById('toast-container'),
};

/* ==================== SERVER CONTROL & DISCOVERY ==================== */

async function scanForBoards() {
    DOM.scanBoardsBtn.textContent = 'Scanning...';
    try {
        const response = await fetch('/api/boards');
        const boards = await response.json();
        
        DOM.boardSelect.innerHTML = '';
        if (boards.length === 0) {
            const opt = document.createElement('option');
            opt.value = '';
            opt.textContent = '-- No boards found (refresh board or power on) --';
            DOM.boardSelect.appendChild(opt);
            DOM.connectBtn.disabled = true;
            showToast('No active boards found', 'warning');
        } else {
            boards.forEach(board => {
                const opt = document.createElement('option');
                opt.value = board; // Actually client.id contains stm32-...
                opt.textContent = `${board} (Active)`;
                DOM.boardSelect.appendChild(opt);
            });
            DOM.connectBtn.disabled = false;
            showToast(`Found ${boards.length} board(s)`, 'success');
        }
    } catch (err) {
        showToast('Error communicating with Local Server', 'error');
    }
    DOM.scanBoardsBtn.textContent = '↺ Scan for Active Boards';
}

DOM.scanBoardsBtn.addEventListener('click', scanForBoards);

DOM.stopServerBtn.addEventListener('click', async () => {
    if (!confirm('Are you sure you want to stop the background server? You will lose connection to the board.')) return;
    try {
        await fetch('/api/stop', { method: 'POST' });
        showToast('Server stopping. You may safely close this tab.', 'success');
        document.body.innerHTML = '<div style="display:flex; height:100vh; width:100%; align-items:center; justify-content:center; flex-direction:column; text-align:center;"><h1>Server Stopped</h1><p>You can safely close this window.</p></div>';
    } catch (err) {
        showToast('Failed to contact server', 'error');
    }
});

DOM.disconnectBtn.addEventListener('click', () => {
    if (STATE.client) {
        STATE.client.end();
    }
});


/* ==================== MQTT CONNECTION ==================== */

function connectMQTT() {
    if (!DOM.boardSelect.value) return;

    // Use regex to extract ID just in case client.id adds stuff
    // Or we expect the client ID to just be the board ID e.g., "stm32-01"
    const boardId = DOM.boardSelect.value;
    const userId = DOM.userInput.value.trim() || 'Admin';

    STATE.currentBoardId = boardId;
    STATE.currentUserId = userId;

    const brokerUrl = `${CONFIG.mqtt.protocol}://${CONFIG.mqtt.host}:${CONFIG.mqtt.port}`;

    STATE.client = mqtt.connect(brokerUrl, {
        clientId: `local-app-${Math.random().toString(16).slice(2, 8)}`,
        clean: true,
        reconnectPeriod: 2000
    });

    STATE.client.on('connect', onMQTTConnect);
    STATE.client.on('message', onMQTTMessage);
    STATE.client.on('error', onMQTTError);
    STATE.client.on('offline', onMQTTOffline);
    STATE.client.on('close', onMQTTClose);
}

function onMQTTConnect() {
    STATE.connected = true;
    DOM.connectionStatus.textContent = `Connected to ${STATE.currentBoardId}`;
    DOM.connectionStatus.classList.remove('offline');
    DOM.connectionStatus.classList.add('online');
    
    // UI Layout toggle
    DOM.connectionPanel.style.display = 'none';
    DOM.dashboardContent.classList.remove('hidden');
    DOM.disconnectBtn.style.display = 'inline-block';

    const topics = [
        `stm32/${STATE.currentBoardId}/state`,
        `stm32/${STATE.currentBoardId}/telemetry`,
        `stm32/${STATE.currentBoardId}/status`
    ];

    topics.forEach(topic => STATE.client.subscribe(topic));
    showToast('Connected to Local Broker & Board', 'success');
}

function onMQTTMessage(topic, payload) {
    try {
        const message = JSON.parse(payload.toString());
        if (topic.endsWith('/state')) handleStateUpdate(message);
        else if (topic.endsWith('/telemetry')) handleTelemetryUpdate(message);
        else if (topic.endsWith('/status')) handleStatusUpdate(message);
    } catch (err) {
        // Not all messages might be JSON, but the ones we care about are
    }
}

function onMQTTError(err) {
    showToast('Connection error', 'error');
}

function onMQTTOffline() {
    STATE.connected = false;
    DOM.connectionStatus.textContent = 'Connecting...';
    DOM.connectionStatus.className = 'status warning';
    DOM.connectionStatus.style.background = 'var(--warning-color)';
}

function onMQTTClose() {
    STATE.connected = false;
    DOM.connectionStatus.textContent = 'Disconnected';
    DOM.connectionStatus.className = 'status offline';
    DOM.connectionStatus.style.background = '';
    
    // UI Layout toggle
    DOM.connectionPanel.style.display = 'block';
    DOM.dashboardContent.classList.add('hidden');
    DOM.disconnectBtn.style.display = 'none';

    // Reset chart
    STATE.telemetryData.timestamps = [];
    STATE.telemetryData.temperatures = [];
    if(STATE.chart) STATE.chart.update();
}

/* ==================== SCRIPT EDITOR ==================== */

DOM.flashScriptBtn.addEventListener('click', () => {
    const scriptText = DOM.scriptEditor.value;
    DOM.compilerOutput.style.display = 'block';
    DOM.compilerOutput.style.color = '#333';
    
    try {
        const bytecode = window.compileScript(scriptText);
        DOM.compilerOutput.textContent = "Compiled Successfully:\n" + bytecode;
        DOM.compilerOutput.style.color = '#10b981'; // success green
        
        // Publish to board
        const topic = `stm32/${STATE.currentBoardId}/script`;
        STATE.client.publish(topic, bytecode, { qos: 1 });
        showToast('Script Flashed to Board!', 'success');
    } catch (e) {
        DOM.compilerOutput.textContent = "Compilation Error: " + e.message;
        DOM.compilerOutput.style.color = 'var(--error-color)';
        showToast('Script Error', 'error');
    }
});

DOM.clearScriptBtn.addEventListener('click', () => {
    DOM.scriptEditor.value = '';
    const topic = `stm32/${STATE.currentBoardId}/script`;
    STATE.client.publish(topic, "END\n", { qos: 1 });
    DOM.compilerOutput.style.display = 'none';
    showToast('Cleared script on board', 'info');
});

/* ==================== MESSAGE HANDLERS ==================== */

function handleStateUpdate(state) {
    if (state.dac) {
        DOM.dac1Slider.value = state.dac.dac1; DOM.dac1Value.value = state.dac.dac1;
        DOM.dac2Slider.value = state.dac.dac2; DOM.dac2Value.value = state.dac.dac2;
    }
    if (state.actuators) {
        const isOn = state.actuators.led6 === true || state.actuators.led6 === 'true';
        DOM.led6Toggle.dataset.state = isOn;
        DOM.led6Toggle.className = `btn btn-toggle ${isOn ? 'on' : 'off'}`;
        DOM.led6Toggle.querySelector('.toggle-label').textContent = isOn ? 'ON' : 'OFF';
    }
    if (state.latency_ms) {
        DOM.latencySlider.value = state.latency_ms; DOM.latencyValue.value = state.latency_ms;
    }
}

function handleTelemetryUpdate(telemetry) {
    if (telemetry.temp !== undefined) {
        DOM.tempValue.textContent = telemetry.temp.toFixed(1);
        const now = new Date();
        STATE.telemetryData.timestamps.push(now);
        STATE.telemetryData.temperatures.push(telemetry.temp);
        if (STATE.telemetryData.timestamps.length > CONFIG.chart.maxDataPoints) {
            STATE.telemetryData.timestamps.shift();
            STATE.telemetryData.temperatures.shift();
        }
    }
    if (telemetry.humid !== undefined) DOM.humidValue.textContent = telemetry.humid.toFixed(1);
    if (telemetry.press !== undefined) DOM.pressValue.textContent = telemetry.press.toFixed(1);
    
    if (telemetry.adc && Array.isArray(telemetry.adc)) {
        telemetry.adc.forEach((val, i) => { if(DOM.adcValues[i]) DOM.adcValues[i].textContent = val; });
    }
}

function handleStatusUpdate(status) {
    if (status.online === false) showToast('Board went offline', 'warning');
    else showToast('Board reconnect recovered online state', 'success');
}

/* ==================== COMMAND SENDING ==================== */

function sendCommand(cmd, value) {
    if (!STATE.connected) return;
    const command = {
        board_id: STATE.currentBoardId, user_id: STATE.currentUserId, cmd: cmd, value: value.toString()
    };
    const topic = `stm32/${STATE.currentBoardId}/commands`;
    STATE.client.publish(topic, JSON.stringify(command), { qos: 1 });
    showToast(`Sent manual override: ${cmd}`, 'info');
}

/* ==================== EVENT LISTENERS ==================== */

DOM.connectBtn.addEventListener('click', connectMQTT);

['dac1', 'dac2', 'latency'].forEach(actuator => {
    const slider = document.getElementById(`${actuator}-slider`);
    const valInput = document.getElementById(`${actuator}-value`);
    const applyBtn = document.getElementById(`${actuator}-apply`);
    
    slider.addEventListener('input', e => valInput.value = e.target.value);
    valInput.addEventListener('input', e => slider.value = e.target.value);
    applyBtn.addEventListener('click', () => sendCommand(actuator.toUpperCase(), slider.value));
});

DOM.led6Toggle.addEventListener('click', () => {
    const currentState = DOM.led6Toggle.dataset.state === 'true';
    sendCommand('LED6', (!currentState).toString());
});

/* ==================== TOAST NOTIFICATIONS ==================== */

function showToast(message, type = 'info') {
    const toast = document.createElement('div');
    toast.className = `toast toast-${type}`;
    toast.textContent = message;
    DOM.toastContainer.appendChild(toast);
    setTimeout(() => toast.classList.add('show'), 10);
    setTimeout(() => {
        toast.classList.remove('show');
        setTimeout(() => toast.remove(), 300);
    }, 4000);
}

/* ==================== CHART INITIALIZATION ==================== */

window.addEventListener('DOMContentLoaded', () => {
    scanForBoards(); // Auto-scan on load!

    const ctx = DOM.tempChart.getContext('2d');
    STATE.chart = new Chart(ctx, {
        type: 'line',
        data: {
            labels: STATE.telemetryData.timestamps,
            datasets: [{
                label: 'Temperature (°C)', data: STATE.telemetryData.temperatures,
                borderColor: '#10b981', backgroundColor: 'rgba(16, 185, 129, 0.1)', tension: 0.4, fill: true
            }]
        },
        options: {
            responsive: true, maintainAspectRatio: false,
            scales: {
                x: { type: 'time', time: { unit: 'second', displayFormats: { second: 'HH:mm:ss' } } },
                y: { title: { display: true, text: 'Temperature (°C)' } }
            }
        }
    });
    setInterval(() => { if (STATE.chart) STATE.chart.update('none'); }, CONFIG.chart.updateInterval);
});
