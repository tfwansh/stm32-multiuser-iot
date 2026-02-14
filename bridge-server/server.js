/**
 * STM32 Multi-User IoT Bridge Server v3.0
 * 
 * Architecture:
 * - Accepts commands from multiple dashboard users
 * - Implements optimistic locking (2-second lease per user)
 * - Serializes commands in queue to prevent race conditions
 * - Forwards validated commands to STM32 boards
 * - Broadcasts state updates to all connected dashboards
 * 
 * @author Antigravity
 * @date Feb 2, 2026
 */

import mqtt from 'mqtt';
import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import { EventEmitter } from 'events';

dotenv.config();

/* ==================== CONFIGURATION ==================== */
const CONFIG = {
  mqtt: {
    host: process.env.MQTT_BROKER_HOST || '57.159.29.89',
    port: parseInt(process.env.MQTT_BROKER_PORT) || 1883,
    clientId: `bridge-server-${Math.random().toString(16).slice(2, 8)}`,
    username: process.env.MQTT_USERNAME || undefined,
    password: process.env.MQTT_PASSWORD || undefined,
    reconnectPeriod: 5000,
    connectTimeout: 30000,
  },
  http: {
    port: parseInt(process.env.HTTP_PORT) || 3000,
  },
  locking: {
    duration: parseInt(process.env.LOCK_DURATION_MS) || 15000, // 15 seconds
    maxQueueSize: parseInt(process.env.MAX_QUEUE_SIZE) || 100,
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

// Coalescing / throttle constants and runtime maps
const DESIRED_STATE_FLUSH_MS = 10;     // publish interval per-board (ms) - tweak if needed
const DASHBOARD_ACK_IMMEDIATE = true;  // send accepted ack immediately on coalesce

/* ==================== STATE MANAGEMENT ==================== */

/**
 * Board Lock Manager
 * Tracks which user has exclusive control of each board
 */
class BoardLockManager {
  constructor(lockDuration) {
    this.locks = new Map(); // board_id → {user_id, timestamp, command, timeout}
    this.lockDuration = lockDuration;
  }

  /**
   * Attempt to acquire lock for user
   * @returns {object} {granted: boolean, owner: string|null, retry_after: number}
   */
  acquire(boardId, userId, command) {
    const now = Date.now();
    const existingLock = this.locks.get(boardId);

    // Check if lock exists and is still valid
    if (existingLock) {
      const elapsed = now - existingLock.timestamp;

      if (elapsed < this.lockDuration) {
        // Lock held by someone else
        if (existingLock.user_id !== userId) {
          return {
            granted: false,
            owner: existingLock.user_id,
            retry_after: this.lockDuration - elapsed,
          };
        }
        // Same user - refresh lock
        this.refresh(boardId, userId, command);
        return { granted: true, owner: userId, retry_after: 0 };
      }

      // Lock expired - clean up
      this.release(boardId);
    }

    // Grant new lock
    const timeout = setTimeout(() => {
      this.release(boardId);
    }, this.lockDuration);

    this.locks.set(boardId, {
      user_id: userId,
      timestamp: now,
      command: command,
      timeout: timeout,
    });

    log.debug(`Lock granted: ${boardId} → ${userId} (${command})`);
    return { granted: true, owner: userId, retry_after: 0 };
  }

  /**
   * Refresh existing lock (extend timeout)
   */
  refresh(boardId, userId, command) {
    const lock = this.locks.get(boardId);
    if (lock && lock.user_id === userId) {
      clearTimeout(lock.timeout);
      lock.timestamp = Date.now();
      lock.command = command;
      lock.timeout = setTimeout(() => this.release(boardId), this.lockDuration);
      log.debug(`Lock refreshed: ${boardId} → ${userId}`);
    }
  }

  /**
   * Release lock for board
   */
  release(boardId) {
    const lock = this.locks.get(boardId);
    if (lock) {
      clearTimeout(lock.timeout);
      this.locks.delete(boardId);
      log.debug(`Lock released: ${boardId}`);
    }
  }

  /**
   * Get current lock owner
   */
  getOwner(boardId) {
    const lock = this.locks.get(boardId);
    if (lock && (Date.now() - lock.timestamp) < this.lockDuration) {
      return lock.user_id;
    }
    return null;
  }
}

/**
 * Command Queue (FIFO processing)
 */
class CommandQueue extends EventEmitter {
  constructor(maxSize) {
    super();
    this.queue = [];
    this.maxSize = maxSize;
    this.processing = false;
  }

  enqueue(command) {
    if (this.queue.length >= this.maxSize) {
      log.warn('Command queue full, dropping oldest command');
      this.queue.shift();
    }
    this.queue.push(command);
    this.emit('enqueued', command);
    this.process();
  }

  async process() {
    if (this.processing || this.queue.length === 0) return;

    this.processing = true;

    while (this.queue.length > 0) {
      const command = this.queue.shift();
      try {
        await this.emit('process', command);
      } catch (err) {
        log.error('Command processing error:', err);
      }

      // Small delay to prevent overwhelming STM32
      await new Promise(resolve => setTimeout(resolve, 10));
    }

    this.processing = false;
  }
}

/* ==================== MQTT CLIENT ==================== */

class BridgeServer {
  constructor() {
    this.client = null;
    this.lockManager = new BoardLockManager(CONFIG.locking.duration);
    this.commandQueue = new CommandQueue(CONFIG.locking.maxQueueSize);
    this.boardStates = new Map(); // Cache latest state per board
    this.statistics = {
      commandsProcessed: 0,
      commandsRejected: 0,
      locksGranted: 0,
      locksRejected: 0,
    };

    // Desired-state coalescing
    // desiredStates: boardId -> { payload: {cmd:value,...}, owner: userId, ts: timestamp }
    this.desiredStates = new Map();
    this.pendingBoards = new Set();
    // lastPublished: boardId -> timestamp
    this.lastPublished = new Map();

    // Setup command queue processor (kept for non-hot path tasks)
    this.commandQueue.on('process', (cmd) => this.processCommand(cmd));

    // Start periodic flush loop for coalesced commands
    setInterval(() => {
      try {
        this.flushDesiredStates();
      } catch (err) {
        log.error('flushDesiredStates error:', err);
      }
    }, DESIRED_STATE_FLUSH_MS);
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
      clean: false, // keep subscriptions on reconnect to reduce churn
    });

    this.client.on('connect', () => this.onConnect());
    this.client.on('message', (topic, payload) => this.onMessage(topic, payload));
    this.client.on('error', (err) => this.onError(err));
    this.client.on('offline', () => log.warn('MQTT client offline'));
    this.client.on('reconnect', () => log.info('Reconnecting to broker...'));
  }

  /**
   * Handle successful MQTT connection
   */
  onConnect() {
    log.info('✓ Connected to MQTT broker');

    // Subscribe to all dashboard commands (wildcard)
    this.client.subscribe('dashboard/+/command', { qos: 1 }, (err) => {
      if (err) {
        log.error('Subscribe to dashboard commands failed:', err);
      } else {
        log.info('Subscribed to: dashboard/+/command');
      }
    });

    // Subscribe to all board states (for caching)
    this.client.subscribe('stm32/+/state', { qos: 1 }, (err) => {
      if (err) {
        log.error('Subscribe to board states failed:', err);
      } else {
        log.info('Subscribed to: stm32/+/state');
      }
    });

    // Subscribe to board status (online/offline)
    this.client.subscribe('stm32/+/status', { qos: 1 }, (err) => {
      if (err) {
        log.error('Subscribe to board status failed:', err);
      } else {
        log.info('Subscribed to: stm32/+/status');
      }
    });
  }

  /**
   * Handle incoming MQTT messages
   */
  onMessage(topic, payload) {
    try {
      const message = JSON.parse(payload.toString());

      // Route based on topic pattern
      if (topic.startsWith('dashboard/') && topic.endsWith('/command')) {
        // Extract user_id from topic: dashboard/{user_id}/command
        const userId = topic.split('/')[1];
        this.handleDashboardCommand(userId, message);

      } else if (topic.match(/^stm32\/[^/]+\/state$/)) {
        // Board state update
        const boardId = topic.split('/')[1];
        this.handleBoardState(boardId, message);

      } else if (topic.match(/^stm32\/[^/]+\/status$/)) {
        // Board status (online/offline)
        const boardId = topic.split('/')[1];
        this.handleBoardStatus(boardId, message);
      }

    } catch (err) {
      log.error('Message parsing error:', err, 'Topic:', topic, 'Payload:', payload.toString());
    }
  }

  /**
   * Handle command from dashboard user
   */
  handleDashboardCommand(userId, command) {
    const { board_id, cmd, value } = command;

    if (!board_id || !cmd || value === undefined) {
      log.warn(`Invalid command from ${userId}:`, command);
      this.sendNotification(userId, {
        type: 'error',
        error: 'INVALID_COMMAND',
        message: 'Missing required fields: board_id, cmd, value',
      });
      this.statistics.commandsRejected++;
      return;
    }

    log.debug(`Command received: ${userId} → ${board_id}: ${cmd}=${value}`);

    // Acquire lock (retains existing optimistic lock semantics)
    const lockResult = this.lockManager.acquire(board_id, userId, cmd);

    if (!lockResult.granted) {
      log.info(`Lock denied: ${board_id} owned by ${lockResult.owner} (${lockResult.retry_after}ms remaining)`);
      this.sendNotification(userId, {
        type: 'error',
        error: 'LOCKED',
        message: `Board controlled by ${lockResult.owner}`,
        owner: lockResult.owner,
        retry_after: lockResult.retry_after,
        board_id: board_id,
      });
      this.statistics.locksRejected++;
      return;
    }

    this.statistics.locksGranted++;

    // COALESCE: merge this command into desiredStates[board_id]
    const existing = this.desiredStates.get(board_id);
    let payloadObj = existing ? existing.payload : {};
    // Use cmd as key so multiple changes merge (e.g., DAC1, LED6)
    payloadObj[cmd] = value;

    this.desiredStates.set(board_id, {
      payload: payloadObj,
      owner: userId,
      ts: Date.now(),
    });

    // Mark pending for flush
    this.pendingBoards.add(board_id);

    // Immediate ack that we accepted the update (not yet sent to board)
    if (DASHBOARD_ACK_IMMEDIATE) {
      this.sendNotification(userId, {
        type: 'accepted',
        message: 'Command accepted and coalesced',
        board_id,
        cmd,
        value,
      });
    }

    log.info(`Command coalesced: ${userId} → ${board_id}: ${cmd}=${value}`);
  }

  /**
   * Process command from queue (forward to STM32)
   */
  async processCommand(command) {
    const { board_id, user_id, cmd, value } = command;

    // Build MQTT message for STM32
    const stm32Command = {
      cmd: cmd,
      value: value,
      user_id: user_id,
      timestamp: Date.now(),
    };

    const topic = `stm32/${board_id}/commands`;

    this.client.publish(topic, JSON.stringify(stm32Command), { qos: 1 }, (err) => {
      if (err) {
        log.error(`Failed to forward command to ${board_id}:`, err);
        this.sendNotification(user_id, {
          type: 'error',
          error: 'PUBLISH_FAILED',
          message: 'Failed to send command to board',
          board_id: board_id,
        });
      } else {
        log.info(`✓ Command forwarded: ${board_id} ← ${cmd}=${value} (user: ${user_id})`);
        this.statistics.commandsProcessed++;

        // Send acknowledgment to user
        this.sendNotification(user_id, {
          type: 'success',
          message: 'Command sent',
          board_id: board_id,
          cmd: cmd,
          value: value,
        });
      }
    });
  }

  /**
   * Handle board state update (cache and log)
   */
  handleBoardState(boardId, state) {
    this.boardStates.set(boardId, {
      ...state,
      last_updated: Date.now(),
    });

    log.debug(`State updated: ${boardId} (user: ${state.last_controlled_by || 'system'})`);
  }

  /**
   * Handle board status change (online/offline)
   */
  handleBoardStatus(boardId, status) {
    const isOnline = status.online === true;
    log.info(`Board ${boardId}: ${isOnline ? 'ONLINE' : 'OFFLINE'}`);

    // If board goes offline, release its lock
    if (!isOnline) {
      this.lockManager.release(boardId);
    }
  }

  /**
   * Flush coalesced desired states to boards (debounced per-board)
   * Sends individual commands in firmware-compatible format:
   * {"cmd":"DAC1","value":123,"user_id":"alice","timestamp":...}
   */
  flushDesiredStates() {
    if (this.pendingBoards.size === 0) return;
    const now = Date.now();

    // Iterate snapshot to avoid mutation issues
    const boards = Array.from(this.pendingBoards);
    for (const boardId of boards) {
      const ds = this.desiredStates.get(boardId);
      if (!ds) {
        this.pendingBoards.delete(boardId);
        continue;
      }

      const last = this.lastPublished.get(boardId) || 0;
      if ((now - last) < DESIRED_STATE_FLUSH_MS) {
        // Throttle per-board publishes
        continue;
      }

      if (!this.client || !this.client.connected) {
        log.warn(`MQTT not connected; deferring publish for ${boardId}`);
        continue;
      }

      const topic = `stm32/${boardId}/commands`;
      const cmds = Object.entries(ds.payload);
      let published = 0;

      // Fallback: send individual commands (firmware-compatible format)
      for (const [cmd, value] of cmds) {
        const singleCmd = {
          cmd: cmd,
          value: value,
          user_id: ds.owner,
          timestamp: Date.now(),
        };

        this.client.publish(topic, JSON.stringify(singleCmd), { qos: 1 }, (err) => {
          if (err) {
            log.error(`Failed to publish ${cmd}=${value} to ${boardId}:`, err);
          } else {
            log.info(`✓ Coalesced ${cmd}=${value} published to ${boardId} (owner: ${ds.owner})`);
            this.statistics.commandsProcessed++;
          }
        });
        published++;
      }

      if (published > 0) {
        this.lastPublished.set(boardId, Date.now());
        this.pendingBoards.delete(boardId);
        this.desiredStates.delete(boardId);

        // Notify the owner that the command was sent
        this.sendNotification(ds.owner, {
          type: 'success',
          message: 'Command sent',
          board_id: boardId,
          cmds: ds.payload,
        });
      }
    }
  }

  /**
   * Send notification to specific user (connection-guarded)
   */
  sendNotification(userId, notification) {
    const topic = `dashboard/${userId}/notification`;
    if (!this.client || !this.client.connected) {
      log.warn('MQTT not connected; cannot send notification', notification);
      return;
    }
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
   * Get current statistics (for health endpoint)
   */
  getStatistics() {
    return {
      ...this.statistics,
      activeLocks: this.lockManager.locks.size,
      queueLength: this.commandQueue.queue.length,
      cachedBoards: this.boardStates.size,
      uptime: process.uptime(),
    };
  }
}

/* ==================== HTTP API (Health Check) ==================== */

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

  // Get board state (cached)
  app.get('/api/board/:boardId/state', (req, res) => {
    const { boardId } = req.params;
    const state = bridgeServer.boardStates.get(boardId);

    if (state) {
      res.json(state);
    } else {
      res.status(404).json({ error: 'Board not found or no state cached' });
    }
  });

  // Get lock status
  app.get('/api/board/:boardId/lock', (req, res) => {
    const { boardId } = req.params;
    const owner = bridgeServer.lockManager.getOwner(boardId);

    res.json({
      board_id: boardId,
      locked: owner !== null,
      owner: owner,
    });
  });

  app.listen(CONFIG.http.port, () => {
    log.info(`HTTP server listening on http://localhost:${CONFIG.http.port}`);
    log.info(`Health check: http://localhost:${CONFIG.http.port}/health`);
  });
}

/* ==================== MAIN ==================== */

function main() {
  console.log('\n╔═══════════════════════════════════════════════════════════╗');
  console.log('║   STM32 Multi-User Bridge Server v3.0                    ║');
  console.log('║   Author: Antigravity                                    ║');
  console.log('╚═══════════════════════════════════════════════════════════╝\n');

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
