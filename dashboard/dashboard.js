/**
 * STM32 Multi-User Dashboard v3.0
 * 
 * Features:
 * - Real-time state synchronization via MQTT WebSocket
 * - Optimistic locking with visual feedback
 * - Live telemetry charts
 * - Toast notifications for errors and confirmations
 * 
 * @author Antigravity
 * @date Feb 2, 2026
 */

/* ==================== CONFIGURATION ==================== */
const CONFIG = {
    mqtt: {
        host: '57.159.29.89',
        port: 8083, // WebSocket port
        protocol: 'ws',
    },
    chart: {
        maxDataPoints: 50,
        updateInterval: 1000, // Update chart every 1 second
    },
    lock: {
        checkInterval: 100, // Check lock status every 100ms
    },
};

// Lock duration must match server (ms)
const LOCK_DURATION_MS = 3000;

/* ==================== STATE ==================== */
const STATE = {
    client: null,
    connected: false,
    currentBoardId: null,
    currentUserId: null,
    boardState: null,
    lockOwner: null,
    lockExpiry: 0,
    telemetryData: {
        timestamps: [],
        temperatures: [],
    },
    chart: null,
    pending: { dac1: null, dac2: null, latency: null },
};

/* ==================== DOM ELEMENTS ==================== */
const DOM = {
    // Connection
    boardSelect: document.getElementById('board-select'),
    userInput: document.getElementById('user-input'),
    connectBtn: document.getElementById('connect-btn'),
    connectionStatus: document.getElementById('connection-status'),
    currentUserDisplay: document.getElementById('current-user'),

    // Dashboard
    dashboardContent: document.getElementById('dashboard-content'),

    // Lock banner
    lockBanner: document.getElementById('lock-banner'),
    lockOwner: document.getElementById('lock-owner'),
    lockCountdown: document.getElementById('lock-countdown'),

    // Actuators
    dac1Slider: document.getElementById('dac1-slider'),
    dac1Value: document.getElementById('dac1-value'),
    dac2Slider: document.getElementById('dac2-slider'),
    dac2Value: document.getElementById('dac2-value'),
    led6Toggle: document.getElementById('led6-toggle'),
    latencySlider: document.getElementById('latency-slider'),
    latencyValue: document.getElementById('latency-value'),
    lastUser: document.getElementById('last-user'),

    // Telemetry
    tempValue: document.getElementById('temp-value'),
    humidValue: document.getElementById('humid-value'),
    pressValue: document.getElementById('press-value'),
    adcValues: [
        document.getElementById('adc0-value'),
        document.getElementById('adc1-value'),
        document.getElementById('adc2-value'),
        document.getElementById('adc3-value'),
        document.getElementById('adc4-value'),
        document.getElementById('adc5-value'),
    ],

    // Chart
    tempChart: document.getElementById('temp-chart'),

    // Toast
    toastContainer: document.getElementById('toast-container'),
};

/* ==================== MQTT CONNECTION ==================== */

function connectMQTT() {
    const boardId = DOM.boardSelect.value;
    const userId = DOM.userInput.value.trim();

    if (!userId) {
        showToast('Please enter your username', 'error');
        return;
    }

    STATE.currentBoardId = boardId;
    STATE.currentUserId = userId;
    DOM.currentUserDisplay.textContent = userId;

    const brokerUrl = `${CONFIG.mqtt.protocol}://${CONFIG.mqtt.host}:${CONFIG.mqtt.port}`;
    console.log(`Connecting to ${brokerUrl} as ${userId}...`);

STATE.client = mqtt.connect(brokerUrl, {
    clientId: `dashboard-${userId}-${Math.random().toString(16).slice(2, 8)}`,
    clean: true,
    reconnectPeriod: 5000,

    username: "bridge-server",
    password: "95390"
});


    STATE.client.on('connect', onMQTTConnect);
    STATE.client.on('message', onMQTTMessage);
    STATE.client.on('error', onMQTTError);
    STATE.client.on('offline', onMQTTOffline);
    STATE.client.on('reconnect', onMQTTReconnect);
}

function onMQTTConnect() {
    console.log('✓ Connected to MQTT broker');
    STATE.connected = true;

    DOM.connectionStatus.textContent = 'Connected';
    DOM.connectionStatus.classList.remove('offline');
    DOM.connectionStatus.classList.add('online');
    DOM.dashboardContent.classList.remove('hidden');
    DOM.connectBtn.disabled = true;

    // Subscribe to topics
    const topics = [
        `stm32/${STATE.currentBoardId}/state`,       // Board state (retained)
        `stm32/${STATE.currentBoardId}/telemetry`,   // Sensor data
        `stm32/${STATE.currentBoardId}/status`,      // Online/offline
        `dashboard/${STATE.currentUserId}/notification`, // Personal notifications
    ];

    topics.forEach(topic => {
        STATE.client.subscribe(topic, { qos: 1 }, (err) => {
            if (err) {
                console.error(`Subscribe failed: ${topic}`, err);
            } else {
                console.log(`Subscribed: ${topic}`);
            }
        });
    });

    showToast('Connected to board', 'success');
}

function onMQTTMessage(topic, payload) {
    try {
        const message = JSON.parse(payload.toString());

        if (topic.endsWith('/state')) {
            handleStateUpdate(message);
        } else if (topic.endsWith('/telemetry')) {
            handleTelemetryUpdate(message);
        } else if (topic.endsWith('/status')) {
            handleStatusUpdate(message);
        } else if (topic.endsWith('/notification')) {
            handleNotification(message);
        }

    } catch (err) {
        console.error('Message parse error:', err, topic, payload.toString());
    }
}

function onMQTTError(err) {
    console.error('MQTT error:', err);
    showToast('Connection error', 'error');
}

function onMQTTOffline() {
    console.warn('MQTT offline');
    STATE.connected = false;
    DOM.connectionStatus.textContent = 'Disconnected';
    DOM.connectionStatus.classList.remove('online');
    DOM.connectionStatus.classList.add('offline');
}

function onMQTTReconnect() {
    console.log('Reconnecting...');
    DOM.connectionStatus.textContent = 'Reconnecting...';
}

/* ==================== MESSAGE HANDLERS ==================== */

/**
 * Handle board state update (retained message with actuator values)
 */
function handleStateUpdate(state) {
    console.log('State update:', state);
    STATE.boardState = state;

    // Update UI with current actuator values
    if (state.dac) {
        updateSlider(DOM.dac1Slider, DOM.dac1Value, state.dac.dac1);
        updateSlider(DOM.dac2Slider, DOM.dac2Value, state.dac.dac2);
    }

    if (state.actuators) {
        updateLED(state.actuators.led6);
    }

    if (state.latency_ms) {
        updateSlider(DOM.latencySlider, DOM.latencyValue, state.latency_ms);
    }

    if (state.last_controlled_by) {
        DOM.lastUser.textContent = state.last_controlled_by;

        // Calculate time since server update
        const timeSinceUpdate = Date.now() - (state.ts || 0);
        const remaining = Math.max(0, LOCK_DURATION_MS - timeSinceUpdate);

        if (state.last_controlled_by !== STATE.currentUserId &&
            state.last_controlled_by !== 'system' &&
            remaining > 0) {
            // Another user has recent control -> show lock for remaining time
            showLockBanner(state.last_controlled_by, remaining);
        } else {
            // No active lock by another user
            if (STATE.lockOwner && STATE.lockOwner !== STATE.currentUserId) {
                hideLockBanner();
            }
        }
    }
}

/**
 * Handle telemetry update (high-frequency sensor data)
 */
function handleTelemetryUpdate(telemetry) {
    // Update sensor displays
    if (telemetry.temp !== undefined) {
        DOM.tempValue.textContent = telemetry.temp.toFixed(1);

        // Add to chart data
        const now = new Date();
        STATE.telemetryData.timestamps.push(now);
        STATE.telemetryData.temperatures.push(telemetry.temp);

        // Keep only last N points
        if (STATE.telemetryData.timestamps.length > CONFIG.chart.maxDataPoints) {
            STATE.telemetryData.timestamps.shift();
            STATE.telemetryData.temperatures.shift();
        }
    }

    if (telemetry.humid !== undefined) {
        DOM.humidValue.textContent = telemetry.humid.toFixed(1);
    }

    if (telemetry.press !== undefined) {
        DOM.pressValue.textContent = telemetry.press.toFixed(1);
    }

    // Update ADC values
    if (telemetry.adc && Array.isArray(telemetry.adc)) {
        telemetry.adc.forEach((value, index) => {
            if (DOM.adcValues[index]) {
                DOM.adcValues[index].textContent = value;
            }
        });
    }
}

/**
 * Handle board status (online/offline)
 */
function handleStatusUpdate(status) {
    if (status.online === false) {
        showToast('Board went offline', 'warning');
        disableControls(true);
    } else if (status.online === true) {
        showToast('Board is online', 'success');
        disableControls(false);
    }
}

/**
 * Handle notification from bridge server
 */
function handleNotification(notification) {
    console.log('Notification:', notification);

    if (notification.type === 'error') {
        if (notification.error === 'LOCKED') {
            // Another user has control
            showLockBanner(notification.owner, notification.retry_after);
            showToast(`Board locked by ${notification.owner}`, 'warning');
        } else {
            showToast(notification.message || 'Command failed', 'error');
        }
    } else if (notification.type === 'accepted') {
        // Server accepted and coalesced the command (you are owner)
        showToast('Command accepted by server', 'info');
        showLockBanner(STATE.currentUserId, LOCK_DURATION_MS);
    } else if (notification.type === 'success') {
        // Final confirmation
        showToast('Command delivered', 'success');
    }
}

/* ==================== UI UPDATES ==================== */

function updateSlider(slider, input, value) {
    slider.value = value;
    input.value = value;
}

function updateLED(state) {
    const isOn = state === true || state === 'true';
    DOM.led6Toggle.dataset.state = isOn;
    DOM.led6Toggle.classList.toggle('off', !isOn);
    DOM.led6Toggle.classList.toggle('on', isOn);
    DOM.led6Toggle.querySelector('.toggle-label').textContent = isOn ? 'ON' : 'OFF';
}

function showLockBanner(owner, durationMs) {
    STATE.lockOwner = owner;
    STATE.lockExpiry = Date.now() + durationMs;

    DOM.lockOwner.textContent = owner;
    DOM.lockBanner.classList.remove('hidden');

    document.body.classList.add('locked');
    disableControls(true);

    updateLockCountdown();
}

function hideLockBanner() {
    DOM.lockBanner.classList.add('hidden');
    STATE.lockOwner = null;
    STATE.lockExpiry = 0;
    document.body.classList.remove('locked');
    disableControls(false);
}

function updateLockCountdown() {
    if (STATE.lockExpiry === 0) return;

    const remaining = Math.max(0, STATE.lockExpiry - Date.now());

    if (remaining > 0) {
        DOM.lockCountdown.textContent = `(${(remaining / 1000).toFixed(1)}s remaining)`;
        setTimeout(updateLockCountdown, 100);
    } else {
        hideLockBanner();
    }
}

function disableControls(disabled) {
    DOM.dac1Slider.disabled = disabled;
    DOM.dac1Value.disabled = disabled;
    DOM.dac2Slider.disabled = disabled;
    DOM.dac2Value.disabled = disabled;
    DOM.led6Toggle.disabled = disabled;
    DOM.latencySlider.disabled = disabled;
    DOM.latencyValue.disabled = disabled;
    // Apply buttons
    const dac1Apply = document.getElementById('dac1-apply');
    const dac2Apply = document.getElementById('dac2-apply');
    const latencyApply = document.getElementById('latency-apply');
    if (dac1Apply) dac1Apply.disabled = disabled;
    if (dac2Apply) dac2Apply.disabled = disabled;
    if (latencyApply) latencyApply.disabled = disabled;
}

/* ==================== COMMAND SENDING ==================== */

function sendCommand(cmd, value) {
    if (!STATE.connected) {
        showToast('Not connected to broker', 'error');
        return;
    }

    // If someone else holds the lock, block the send
    if (STATE.lockOwner && STATE.lockOwner !== STATE.currentUserId) {
        const remaining = Math.max(0, STATE.lockExpiry - Date.now());
        showToast(`Locked by ${STATE.lockOwner} — try again in ${Math.ceil(remaining / 1000)}s`, 'warning');
        return;
    }

    const command = {
        board_id: STATE.currentBoardId,
        user_id: STATE.currentUserId,
        cmd: cmd,
        value: value,
        timestamp: Date.now(),
    };

    const topic = `dashboard/${STATE.currentUserId}/command`;

    // Brief disable during publish
    disableControls(true);

    STATE.client.publish(topic, JSON.stringify(command), { qos: 1 }, (err) => {
        disableControls(false);

        if (err) {
            console.error('Publish failed:', err);
            showToast('Failed to send command', 'error');
        } else {
            console.log('Command sent:', cmd, value);
            // Optimistic UX: claim control locally for duration
            showLockBanner(STATE.currentUserId, LOCK_DURATION_MS);
        }
    });
}

/* ==================== EVENT LISTENERS ==================== */

// Connect button
DOM.connectBtn.addEventListener('click', connectMQTT);

// DAC1: preview on input, apply on button
DOM.dac1Slider.addEventListener('input', (e) => {
    DOM.dac1Value.value = e.target.value;
    STATE.pending.dac1 = parseInt(e.target.value);
});
DOM.dac1Value.addEventListener('input', (e) => {
    const v = Math.max(0, Math.min(4095, parseInt(e.target.value) || 0));
    DOM.dac1Slider.value = v;
    STATE.pending.dac1 = v;
});
DOM.dac1Apply = document.getElementById('dac1-apply');
DOM.dac1Apply.addEventListener('click', () => {
    if (STATE.pending.dac1 === null) return;
    sendCommand('DAC1', STATE.pending.dac1);
    STATE.pending.dac1 = null;
});

// DAC2: preview on input, apply on button
DOM.dac2Slider.addEventListener('input', (e) => {
    DOM.dac2Value.value = e.target.value;
    STATE.pending.dac2 = parseInt(e.target.value);
});
DOM.dac2Value.addEventListener('input', (e) => {
    const v = Math.max(0, Math.min(4095, parseInt(e.target.value) || 0));
    DOM.dac2Slider.value = v;
    STATE.pending.dac2 = v;
});
DOM.dac2Apply = document.getElementById('dac2-apply');
DOM.dac2Apply.addEventListener('click', () => {
    if (STATE.pending.dac2 === null) return;
    sendCommand('DAC2', STATE.pending.dac2);
    STATE.pending.dac2 = null;
});

// LED6 toggle
DOM.led6Toggle.addEventListener('click', () => {
    const currentState = DOM.led6Toggle.dataset.state === 'true';
    sendCommand('LED6', !currentState);
});

// Latency: preview on input, apply on button
DOM.latencySlider.addEventListener('input', (e) => {
    DOM.latencyValue.value = e.target.value;
    STATE.pending.latency = parseInt(e.target.value);
});
DOM.latencyValue.addEventListener('input', (e) => {
    const v = Math.max(10, Math.min(10000, parseInt(e.target.value) || 100));
    DOM.latencySlider.value = v;
    STATE.pending.latency = v;
});
DOM.latencyApply = document.getElementById('latency-apply');
DOM.latencyApply.addEventListener('click', () => {
    if (STATE.pending.latency === null) return;
    sendCommand('LATENCY', STATE.pending.latency);
    STATE.pending.latency = null;
});

// Enter key in username field
DOM.userInput.addEventListener('keypress', (e) => {
    if (e.key === 'Enter') {
        connectMQTT();
    }
});

/* ==================== TOAST NOTIFICATIONS ==================== */

function showToast(message, type = 'info') {
    const toast = document.createElement('div');
    toast.className = `toast toast-${type}`;
    toast.textContent = message;

    DOM.toastContainer.appendChild(toast);

    // Trigger animation
    setTimeout(() => toast.classList.add('show'), 10);

    // Auto-remove after 4 seconds
    setTimeout(() => {
        toast.classList.remove('show');
        setTimeout(() => toast.remove(), 300);
    }, 4000);
}

/* ==================== CHART INITIALIZATION ==================== */

function initChart() {
    const ctx = DOM.tempChart.getContext('2d');

    STATE.chart = new Chart(ctx, {
        type: 'line',
        data: {
            labels: STATE.telemetryData.timestamps,
            datasets: [{
                label: 'Temperature (°C)',
                data: STATE.telemetryData.temperatures,
                borderColor: 'rgb(75, 192, 192)',
                backgroundColor: 'rgba(75, 192, 192, 0.1)',
                tension: 0.4,
                fill: true,
            }]
        },
        options: {
            responsive: true,
            maintainAspectRatio: true,
            scales: {
                x: {
                    type: 'time',
                    time: {
                        unit: 'second',
                        displayFormats: {
                            second: 'HH:mm:ss'
                        }
                    },
                    title: {
                        display: true,
                        text: 'Time'
                    }
                },
                y: {
                    title: {
                        display: true,
                        text: 'Temperature (°C)'
                    }
                }
            },
            plugins: {
                legend: {
                    display: true,
                    position: 'top',
                }
            }
        }
    });

    // Update chart periodically
    setInterval(() => {
        if (STATE.chart) {
            STATE.chart.update('none'); // Update without animation for performance
        }
    }, CONFIG.chart.updateInterval);
}

/* ==================== INITIALIZATION ==================== */

window.addEventListener('DOMContentLoaded', () => {
    console.log('Dashboard initialized');
    initChart();

    // Auto-fill username from localStorage if available
    const savedUsername = localStorage.getItem('mqtt_username');
    if (savedUsername) {
        DOM.userInput.value = savedUsername;
    }

    // Save username on change
    DOM.userInput.addEventListener('blur', () => {
        localStorage.setItem('mqtt_username', DOM.userInput.value);
    });
});
