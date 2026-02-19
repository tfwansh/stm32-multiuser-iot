/**
 * STM32 Multi-User IoT Bridge Server v5.0
 * 
 * AUTHORITATIVE STATE ARCHITECTURE
 * 
 * Server is the single source of truth for board state.
 * Dashboards read/write to server state (instant feedback).
 * Board is a dumb I/O device that executes commands and sends telemetry.
 * 
 * Features:
 * - Instant state synchronization across all dashboards
 * - Instant lock broadcast when any user makes changes
 * - Board latency doesn't affect UI responsiveness
 * - Perfect multi-user coordination
 * 
 * @author Antigravity
 * @date Feb 16, 2026
 */

import mqtt from 'mqtt';
import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';

dotenv.config();

/* ==================== CONFIGURATION ==================== */
const CONFIG = {
  mqtt: {
    host: process.env.MQTT_BROKER_HOST || '57.159.29.89',
    port: parseInt(process.env.MQTT_BROKER_PORT) || 1883,
    clientId: `bridge-server-${Math.random().toString(16).slice(2, 8)}`,
    username: process.env.MQTT_USERNAME || 'bridge-server',
    password: process.env.MQTT_PASSWORD || '95390',
    reconnectPeriod: 5000,
    connectTimeout: 30000,
    keepalive: 30,
  },
  http: {
    port: parseInt(process.env.HTTP_PORT) || 3001,
  },
  locking: {
    duration: parseInt(process.env.LOCK_DURATION_MS) || 3000, // 3 seconds
  },
  logLevel: process.env.LOG_LEVEL || 'info',
};

/* ==================== LOGGING ==================== */
const LOG_LEVELS = { debug: 0, info: 1, warn: 2, error: 3 };
const currentLogLevel = LOG_LEVELS[CONFIG.logLevel] || LOG_LEVELS.info;

const log = {
  debug: (...args) => currentLogLevel <= 0 && console.log('[DEBUG]', ...args),
  info: (...args) => currentLogLevel <= 1 && console.log('[INFO]', ...args),
  warn: (...args) => currentLogLevel <= 2 && console.warn('[WARN]', ...args),
  error: (...args) => currentLogLevel <= 3 && console.error('[ERROR]', ...args),
};

/* ==================== AUTHORITATIVE STATE ==================== */

class BoardStateManager {
  constructor() {
    // Central authoritative state for all boards
    this.states = new Map(); // boardId → state object
    
    // Active locks
    this.locks = new Map(); // boardId → { userId, expiresAt, timeout }
    
    // Statistics
    this.stats = {
      commandsProcessed: 0,
      stateUpdates: 0,
      telemetryUpdates: 0,
      locksGranted: 0,
      locksDenied: 0,
    };
  }

  /**
   * Initialize board with default state
   */
  initBoard(boardId) {
    if (!this.states.has(boardId)) {
      this.states.set(boardId, {
        board_id: boardId,
        online: false,
        actuators: {
          dac1: 0,
          dac2: 0,
          led6: false,
          latency_ms: 100,
        },
        telemetry: {
          temp: 0,
          humid: 0,
          press: 0,
          adc: [0, 0, 0, 0, 0, 0],
          seq: 0,
        },
        metadata: {
          last_controlled_by: 'system',
          last_update: Date.now(),
          fw_version: 'unknown',
        },
        lock: null, // { userId, expiresAt } when locked
      });
      log.info(`Initialized board: ${boardId}`);
    }
    return this.states.get(boardId);
  }

  /**
   * Get current state for board
   */
  getState(boardId) {
    return this.states.get(boardId) || this.initBoard(boardId);
  }

  /**
   * Update actuator value and return new state
   */
  updateActuator(boardId, actuator, value, userId) {
    const state = this.getState(boardId);
    
    // Update actuator value
    state.actuators[actuator] = value;
    state.metadata.last_controlled_by = userId;
    state.metadata.last_update = Date.now();
    
    this.stats.stateUpdates++;
    
    log.debug(`State updated: ${boardId}.${actuator} = ${value} (${userId})`);
    return state;
  }

  /**
   * Update telemetry data
   */
  updateTelemetry(boardId, telemetry) {
    const state = this.getState(boardId);
    
    // Merge telemetry data
    state.telemetry = {
      ...state.telemetry,
      ...telemetry,
      last_update: Date.now(),
    };
    
    this.stats.telemetryUpdates++;
    return state;
  }

  /**
   * Set board online/offline status
   */
  setOnlineStatus(boardId, online) {
    const state = this.getState(boardId);
    state.online = online;
    
    // Clear lock if board goes offline
    if (!online) {
      this.releaseLock(boardId);
    }
    
    log.info(`Board ${boardId}: ${online ? 'ONLINE' : 'OFFLINE'}`);
    return state;
  }

  /**
   * Attempt to acquire lock for user
   */
  acquireLock(boardId, userId) {
    const now = Date.now();
    const state = this.getState(boardId);
    const existingLock = state.lock;

    // Check if lock exists and is still valid
    if (existingLock) {
      if (existingLock.expiresAt > now) {
        // Lock still active
        if (existingLock.userId === userId) {
          // Same user - refresh lock
          existingLock.expiresAt = now + CONFIG.locking.duration;
          log.debug(`Lock refreshed: ${boardId} → ${userId}`);
          this.stats.locksGranted++;
          return { granted: true, owner: userId };
        } else {
          // Different user - deny
          const remaining = existingLock.expiresAt - now;
          log.debug(`Lock denied: ${boardId} owned by ${existingLock.userId} (${remaining}ms)`);
          this.stats.locksDenied++;
          return { 
            granted: false, 
            owner: existingLock.userId,
            expiresAt: existingLock.expiresAt 
          };
        }
      }
      // Lock expired - will grant new one
    }

    // Grant new lock
    state.lock = {
      userId: userId,
      expiresAt: now + CONFIG.locking.duration,
    };

    // Auto-release after duration
    setTimeout(() => {
      if (state.lock && state.lock.userId === userId) {
        this.releaseLock(boardId);
      }
    }, CONFIG.locking.duration);

    log.info(`Lock granted: ${boardId} → ${userId} (${CONFIG.locking.duration}ms)`);
    this.stats.locksGranted++;
    return { granted: true, owner: userId };
  }

  /**
   * Release lock for board
   */
  releaseLock(boardId) {
    const state = this.states.get(boardId);
    if (state && state.lock) {
      log.info(`Lock released: ${boardId} (was ${state.lock.userId})`);
      state.lock = null;
    }
  }

  /**
   * Get statistics
   */
  getStatistics() {
    return {
      ...this.stats,
      activeBoards: this.states.size,
      activeLocks: Array.from(this.states.values()).filter(s => s.lock).length,
    };
  }
}

/* ==================== BRIDGE SERVER ==================== */

class BridgeServer {
  constructor() {
    this.client = null;
    this.stateManager = new BoardStateManager();
  }

  /**
   * Initialize MQTT connection
   */
  connect() {
    log.info(`Connecting to MQTT broker at ${CONFIG.mqtt.host}:${CONFIG.mqtt.port}`);
    
    this.client = mqtt.connect(`mqtt://${CONFIG.mqtt.host}:${CONFIG.mqtt.port}`, {
      clientId: CONFIG.mqtt.clientId,
      username: CONFIG.mqtt.username,
      password: CONFIG.mqtt.password,
      reconnectPeriod: CONFIG.mqtt.reconnectPeriod,
      connectTimeout: CONFIG.mqtt.connectTimeout,
      keepalive: CONFIG.mqtt.keepalive,
      clean: true,
    });

    this.client.on('connect', () => this.onConnect());
    this.client.on('message', (topic, payload) => this.onMessage(topic, payload));
    this.client.on('error', (err) => this.onError(err));
    this.client.on('offline', () => log.warn('MQTT client offline'));
    this.client.on('reconnect', () => log.info('Reconnecting to broker...'));
    this.client.on('close', () => log.warn('MQTT connection closed'));
  }

  /**
   * Handle successful MQTT connection
   */
  onConnect() {
    log.info('✓ Connected to MQTT broker');

    // Subscribe to dashboard commands
    this.client.subscribe('dashboard/+/command', { qos: 1 }, (err) => {
      if (err) {
        log.error('Subscribe to dashboard commands failed:', err);
      } else {
        log.info('Subscribed to: dashboard/+/command');
      }
    });

    // Subscribe to board telemetry
    this.client.subscribe('stm32/+/telemetry', { qos: 0 }, (err) => {
      if (err) {
        log.error('Subscribe to board telemetry failed:', err);
      } else {
        log.info('Subscribed to: stm32/+/telemetry');
      }
    });

    // Subscribe to board status
    this.client.subscribe('stm32/+/status', { qos: 1 }, (err) => {
      if (err) {
        log.error('Subscribe to board status failed:', err);
      } else {
        log.info('Subscribed to: stm32/+/status');
      }
    });

    log.info('✓ Server ready - authoritative state mode active');
  }

  /**
   * Handle incoming MQTT messages
   */
  onMessage(topic, payload) {
    try {
      const message = JSON.parse(payload.toString());

      if (topic.startsWith('dashboard/') && topic.endsWith('/command')) {
        const userId = topic.split('/')[1];
        this.handleDashboardCommand(userId, message);

      } else if (topic.match(/^stm32\/[^/]+\/telemetry$/)) {
        const boardId = topic.split('/')[1];
        this.handleBoardTelemetry(boardId, message);

      } else if (topic.match(/^stm32\/[^/]+\/status$/)) {
        const boardId = topic.split('/')[1];
        this.handleBoardStatus(boardId, message);
      }

    } catch (err) {
      log.error('Message parsing error:', err, 'Topic:', topic);
    }
  }

  /**
   * Handle command from dashboard user
   * This is the KEY function - instant state update + lock broadcast
   */
  handleDashboardCommand(userId, command) {
    const { board_id, cmd, value } = command;

    if (!board_id || !cmd || value === undefined) {
      log.warn(`Invalid command from ${userId}:`, command);
      return;
    }

    log.info(`Command received: ${userId} → ${board_id}: ${cmd}=${value}`);

    // 1. TRY TO ACQUIRE LOCK
    const lockResult = this.stateManager.acquireLock(board_id, userId);

    if (!lockResult.granted) {
      // Lock denied - notify user only
      log.info(`Lock denied: ${board_id} owned by ${lockResult.owner}`);
      this.sendNotification(userId, {
        type: 'error',
        error: 'LOCKED',
        message: `Board controlled by ${lockResult.owner}`,
        owner: lockResult.owner,
        expires_at: lockResult.expiresAt,
        board_id: board_id,
      });
      return;
    }

    // 2. UPDATE AUTHORITATIVE STATE (INSTANT)
    const actuatorMap = {
      'DAC1': 'dac1',
      'DAC2': 'dac2',
      'LED6': 'led6',
      'LATENCY': 'latency_ms',
    };

    const actuatorKey = actuatorMap[cmd];
    if (!actuatorKey) {
      log.warn(`Unknown command: ${cmd}`);
      return;
    }

    const newState = this.stateManager.updateActuator(board_id, actuatorKey, value, userId);

    // 3. BROADCAST STATE TO ALL DASHBOARDS (INSTANT)
    this.broadcastState(board_id, newState);

    // 4. FORWARD TO BOARD (ASYNC, FIRE-AND-FORGET)
    this.forwardCommandToBoard(board_id, cmd, value, userId);

    log.info(`✓ State updated & broadcast: ${board_id}.${cmd}=${value} (${userId})`);
  }

  /**
   * Broadcast current state to ALL dashboards
   */
  broadcastState(boardId, state) {
    const topic = `server/state/${boardId}`;
    
    const payload = {
      board_id: boardId,
      online: state.online,
      ts: Date.now(),
      ...state.actuators,
      last_controlled_by: state.metadata.last_controlled_by,
      fw: state.metadata.fw_version,
      // Lock info for UI
      locked_by: state.lock ? state.lock.userId : null,
      lock_expires_at: state.lock ? state.lock.expiresAt : null,
    };

    this.client.publish(topic, JSON.stringify(payload), { qos: 1, retain: true }, (err) => {
      if (err) {
        log.error(`Failed to broadcast state for ${boardId}:`, err);
      }
    });
  }

  /**
   * Broadcast telemetry to ALL dashboards
   */
  broadcastTelemetry(boardId, telemetry) {
    const topic = `server/telemetry/${boardId}`;
    
    const payload = {
      board_id: boardId,
      ts: Date.now(),
      ...telemetry,
    };

    this.client.publish(topic, JSON.stringify(payload), { qos: 0 }, (err) => {
      if (err) {
        log.error(`Failed to broadcast telemetry for ${boardId}:`, err);
      }
    });
  }

  /**
   * Forward command to physical board (async, eventual consistency)
   */
  forwardCommandToBoard(boardId, cmd, value, userId) {
    const topic = `stm32/${boardId}/commands`;
    
    const payload = {
      cmd: cmd,
      value: value,
      user_id: userId,
      timestamp: Date.now(),
    };

    this.client.publish(topic, JSON.stringify(payload), { qos: 1 }, (err) => {
      if (err) {
        log.error(`Failed to forward command to board ${boardId}:`, err);
      } else {
        log.debug(`Command forwarded to board: ${boardId} ← ${cmd}=${value}`);
        this.stateManager.stats.commandsProcessed++;
      }
    });
  }

  /**
   * Handle telemetry from board
   */
  handleBoardTelemetry(boardId, telemetry) {
    // Update authoritative telemetry state
    const state = this.stateManager.updateTelemetry(boardId, telemetry);
    
    // Broadcast to all dashboards
    this.broadcastTelemetry(boardId, telemetry);
    
    log.debug(`Telemetry updated: ${boardId} (temp=${telemetry.temp}°C)`);
  }

  /**
   * Handle board status (online/offline)
   */
  handleBoardStatus(boardId, status) {
    const isOnline = status.online === true;
    
    // Update state
    const state = this.stateManager.setOnlineStatus(boardId, isOnline);
    
    // Broadcast updated state
    this.broadcastState(boardId, state);
    
    log.info(`Board ${boardId}: ${isOnline ? 'ONLINE' : 'OFFLINE'}`);
  }

  /**
   * Send notification to specific user
   */
  sendNotification(userId, notification) {
    const topic = `dashboard/${userId}/notification`;
    this.client.publish(topic, JSON.stringify(notification), { qos: 1 }, (err) => {
      if (err) log.error('Notification publish failed:', err);
    });
  }

  /**
   * Handle MQTT errors
   */
  onError(err) {
    log.error('MQTT error:', err);
  }

  /**
   * Get current statistics
   */
  getStatistics() {
    return this.stateManager.getStatistics();
  }

  /**
   * Get all board states
   */
  getAllStates() {
    const states = {};
    for (const [boardId, state] of this.stateManager.states) {
      states[boardId] = state;
    }
    return states;
  }
}

/* ==================== HTTP API ==================== */

function startHttpServer(bridgeServer) {
  const app = express();
  app.use(cors());
  app.use(express.json());

  // Health check endpoint
  app.get('/health', (req, res) => {
    res.json({
      status: 'ok',
      mqtt: bridgeServer.client?.connected ? 'connected' : 'disconnected',
      statistics: bridgeServer.getStatistics(),
      timestamp: new Date().toISOString(),
    });
  });

  // Get all board states
  app.get('/api/boards', (req, res) => {
    res.json(bridgeServer.getAllStates());
  });

  // Get specific board state
  app.get('/api/board/:boardId/state', (req, res) => {
    const { boardId } = req.params;
    const state = bridgeServer.stateManager.getState(boardId);
    res.json(state);
  });

  app.listen(CONFIG.http.port, () => {
    log.info(`HTTP server listening on http://localhost:${CONFIG.http.port}`);
    log.info(`Health check: http://localhost:${CONFIG.http.port}/health`);
  });
}

/* ==================== MAIN ==================== */

function main() {
  console.log('\n╔═══════════════════════════════════════════════════════════╗');
  console.log('║   STM32 Bridge Server v5.0 - Authoritative State         ║');
  console.log('║   Server is single source of truth                       ║');
  console.log('║   Instant multi-user synchronization                     ║');
  console.log('╚═══════════════════════════════════════════════════════════╝\n');

  log.info(`Configuration:`);
  log.info(`  - Lock duration: ${CONFIG.locking.duration}ms`);
  log.info(`  - MQTT broker: ${CONFIG.mqtt.host}:${CONFIG.mqtt.port}`);

  const bridgeServer = new BridgeServer();
  bridgeServer.connect();
  startHttpServer(bridgeServer);

  // Graceful shutdown
  process.on('SIGINT', () => {
    log.info('\nShutting down gracefully...');
    bridgeServer.client?.end();
    process.exit(0);
  });

  // Log statistics every 60 seconds
  setInterval(() => {
    log.info('Statistics:', bridgeServer.getStatistics());
  }, 60000);
}

main();

