import express, { Request, Response, NextFunction } from 'express';
import cors from 'cors';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { createWriteStream, existsSync, mkdirSync } from 'fs';
import { IMAPConnector, YAHOO_IMAP_DEFAULTS, GMAIL_IMAP_DEFAULTS, getIMAPSettings, detectEmailProvider, getProviderConnectionOptions, type EmailProvider } from './connector.js';
import { KeyedMutex } from './async-lock.js';
import { v4 as uuidv4 } from 'uuid';
import { sendStreamError, createAbortGuard } from './http-stream.js';
import { compactExtractionResult, type CompactExtractionResult } from './extraction-stream.js';
import { EmailFetcher, EmailDeleter } from './fetcher.js';
import { EmailParser } from './parser.js';
import { RegexExtractor } from './extractor.js';
import { CSVExporter } from './exporters/csv.js';
import { ExcelExporter } from './exporters/excel.js';
import { SQLiteExporter } from './exporters/sqlite.js';
import { register, login, logout, validateToken, AuthError, User, ensureDefaultUser } from './auth.js';
import {
  getMailboxes,
  saveMailbox,
  updateMailbox,
  deleteMailbox,
  decryptPassword,
  getPatterns,
  savePattern,
  deletePattern,
  updatePattern,
  updatePatternLastUsed,
  StorageError,
  ValidationError,
} from './storage.js';
import { generateFromTarget, validateRegex, testRegexMatch } from './regex-generator.js';
import { resolveBrowserViewSearchableText } from './browser-view-resolver.js';
import type { IMAPConfig, FetchFilter, ExtractionPattern } from './types.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// ============================================
// Logging Setup
// ============================================

// Check if --log flag is passed
const enableFileLogging = process.argv.includes('--log');

if (enableFileLogging) {
  // Create logs directory if it doesn't exist
  const logsDir = join(__dirname, '../logs');
  if (!existsSync(logsDir)) {
    mkdirSync(logsDir, { recursive: true });
  }

  // Create log file with timestamp
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const logFile = join(logsDir, `server-${timestamp}.log`);
  const logStream = createWriteStream(logFile, { flags: 'a' });

  // Override console methods to also write to file
  const originalConsoleLog = console.log;
  const originalConsoleError = console.error;
  const originalConsoleWarn = console.warn;

  const formatLogMessage = (level: string, args: unknown[]) => {
    const time = new Date().toISOString();
    const message = args.map(arg =>
      typeof arg === 'object' ? JSON.stringify(arg) : String(arg)
    ).join(' ');
    return `[${time}] [${level}] ${message}\n`;
  };

  console.log = (...args: unknown[]) => {
    originalConsoleLog.apply(console, args);
    logStream.write(formatLogMessage('INFO', args));
  };

  console.error = (...args: unknown[]) => {
    originalConsoleError.apply(console, args);
    logStream.write(formatLogMessage('ERROR', args));
  };

  console.warn = (...args: unknown[]) => {
    originalConsoleWarn.apply(console, args);
    logStream.write(formatLogMessage('WARN', args));
  };

  console.log(`[Server] Logging to file: ${logFile}`);
}

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(join(__dirname, '../public')));

// Extend Express Request to include user
declare global {
  namespace Express {
    interface Request {
      user?: User;
    }
  }
}

// Store active connections with metadata
interface ConnectionSession {
  connector: IMAPConnector;
  connection: any;
  email: string;
  password: string;
  provider: EmailProvider;
  createdAt: number;
  lastActivity: number;
  healthFailureLogged: boolean;
}

const connections = new Map<string, ConnectionSession>();
// One mutex per session id: every IMAP operation on a connection runs serially.
const sessionLocks = new KeyedMutex();

// Connection health check interval (every 2 minutes)
const HEALTH_CHECK_INTERVAL = 120000;
// Connection idle timeout (30 minutes for long extractions)
const CONNECTION_IDLE_TIMEOUT = 1800000;
// Batch size for extraction (check connection health every N emails)
const EXTRACTION_BATCH_SIZE = 100;

/**
 * Reconnect a session. Caller MUST hold the session lock.
 */
async function reconnectSessionLocked(sessionId: string, session: ConnectionSession): Promise<boolean> {
  const imapSettings = getIMAPSettings(session.provider);

  try {
    await session.connector.disconnect();
  } catch {
    // Ignore disconnect errors
  }

  const result = await session.connector.connect({
    email: session.email,
    password: session.password,
    host: imapSettings.host,
    port: imapSettings.port,
    tls: imapSettings.tls,
  });

  if (result.success && result.connection) {
    session.connection = result.connection;
    session.lastActivity = Date.now();
    session.healthFailureLogged = false;
    console.log(`[Server] Session ${sessionId} reconnected successfully`);
    return true;
  }

  console.log(`[Server] Session ${sessionId} reconnection failed: ${result.error}`);
  connections.delete(sessionId);
  return false;
}

/**
 * Ensure the session is connected. Caller MUST hold the session lock.
 */
async function ensureSessionConnectedLocked(sessionId: string, session: ConnectionSession): Promise<boolean> {
  session.lastActivity = Date.now();

  if (session.connector.isConnected()) {
    return true;
  }

  console.log(`[Server] Session ${sessionId} disconnected, attempting reconnect...`);
  return reconnectSessionLocked(sessionId, session);
}

/**
 * Run a request handler under the per-session lock. The lock is held by the
 * `runExclusive` try/finally for exactly as long as the handler runs, so:
 * - a client that disconnects while queued cannot leak the lock;
 * - a client that disconnects mid-operation cannot release the lock early
 *   while the IMAP command is still running.
 *
 * The abort guard is installed before queueing, so disconnects are visible
 * even while waiting for the lock.
 */
async function runWithSession(
  req: Request,
  res: Response,
  sessionId: unknown,
  handler: (session: ConnectionSession, isAborted: () => boolean) => Promise<unknown>
): Promise<void> {
  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    res.status(400).json({ error: 'Not connected' });
    return;
  }

  const isAborted = createAbortGuard(req, res);

  await sessionLocks.runExclusive(sessionId, async () => {
    if (isAborted() || res.destroyed || res.writableEnded) {
      return;
    }

    const session = connections.get(sessionId);
    if (!session) {
      res.status(400).json({ error: 'Not connected' });
      return;
    }

    if (!(await ensureSessionConnectedLocked(sessionId, session))) {
      res.status(400).json({ error: 'Not connected' });
      return;
    }

    try {
      await handler(session, isAborted);
    } finally {
      session.lastActivity = Date.now();
    }
  });
}

type SessionLockResult<T> = { ok: true; value: T } | { ok: false };

/**
 * Run one IMAP operation under the per-session lock. Used by /api/extract,
 * which releases the lock between batches so other requests can interleave.
 */
async function withSessionLock<T>(
  sessionId: string,
  fn: (session: ConnectionSession) => Promise<T>
): Promise<SessionLockResult<T>> {
  return sessionLocks.runExclusive(sessionId, async () => {
    const session = connections.get(sessionId);
    if (!session) {
      return { ok: false as const };
    }

    if (!(await ensureSessionConnectedLocked(sessionId, session))) {
      return { ok: false as const };
    }

    try {
      return { ok: true as const, value: await fn(session) };
    } finally {
      session.lastActivity = Date.now();
    }
  });
}

/**
 * Force a reconnect under the session lock (used after a failed fetch).
 */
async function forceReconnectSession(sessionId: string): Promise<boolean> {
  return sessionLocks.runExclusive(sessionId, async () => {
    const session = connections.get(sessionId);
    if (!session) {
      return false;
    }
    return reconnectSessionLocked(sessionId, session);
  });
}

/**
 * Single keep-alive watchdog. NOOPs only when the session is idle AND the
 * lock is free, so it can never interleave with fetch/search/delete.
 */

let healthCheckRunning = false;

async function checkSingleSession(sessionId: string, session: ConnectionSession): Promise<void> {
  const now = Date.now();

  if (now - session.lastActivity > CONNECTION_IDLE_TIMEOUT) {
    // Never queue a teardown behind an active operation.
    if (sessionLocks.isBusy(sessionId)) {
      return;
    }

    await sessionLocks.runExclusive(sessionId, async () => {
      const current = connections.get(sessionId);
      if (!current || current !== session) {
        return;
      }

      // Re-check under the lock: a queued request may have just refreshed it.
      if (Date.now() - current.lastActivity <= CONNECTION_IDLE_TIMEOUT) {
        return;
      }

      console.log(`[Server] Session ${sessionId} idle for too long, disconnecting...`);
      try {
        await current.connector.disconnect();
      } catch {
        // Ignore disconnect errors
      }
      connections.delete(sessionId);
    });
    return;
  }

  if (sessionLocks.isBusy(sessionId)) {
    return;
  }

  const keepAliveInterval = getProviderConnectionOptions(session.provider).idleTimeout;
  if (Date.now() - session.lastActivity < keepAliveInterval) {
    return;
  }

  const healthy = await sessionLocks.runExclusive(sessionId, async () => {
    const current = connections.get(sessionId);
    if (!current || current !== session) {
      // Session disappeared while waiting for the lock; nothing to check.
      return true;
    }

    try {
      return await current.connector.checkHealth();
    } catch {
      return false;
    }
  });

  if (!healthy && !session.healthFailureLogged) {
    session.healthFailureLogged = true;
    console.log(`[Server] Session ${sessionId} unhealthy, will reconnect on next request`);
  }
}

const healthCheckTimer = setInterval(() => {
  if (healthCheckRunning) {
    return;
  }
  healthCheckRunning = true;

  void (async () => {
    try {
      const entries = [...connections.entries()];
      await Promise.allSettled(
        entries.map(([sessionId, session]) => checkSingleSession(sessionId, session))
      );
    } finally {
      healthCheckRunning = false;
    }
  })();
}, HEALTH_CHECK_INTERVAL);

healthCheckTimer.unref();

// ============================================
// Authentication Middleware
// ============================================

/**
 * Authentication middleware - extracts token from Authorization header,
 * validates it, and attaches user to request.
 * Returns 401 for invalid/missing tokens.
 */
export const authMiddleware = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  const authHeader = req.headers.authorization;

  if (!authHeader) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }

  // Extract token from "Bearer <token>" format
  const parts = authHeader.split(' ');
  if (parts.length !== 2 || parts[0] !== 'Bearer') {
    res.status(401).json({ error: 'Invalid authorization header format' });
    return;
  }

  const token = parts[1];

  try {
    const user = await validateToken(token);
    if (!user) {
      res.status(401).json({ error: 'Session expired, please login again' });
      return;
    }

    req.user = user;
    next();
  } catch (error) {
    res.status(401).json({ error: 'Invalid session token' });
  }
};

// ============================================
// Health Check and System Endpoints
// ============================================

// GET /health - Health check endpoint for Docker
app.get('/health', (req: Request, res: Response) => {
  res.status(200).json({
    status: 'healthy',
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
    version: '1.0.0'
  });
});

// GET /api/status - Detailed system status
app.get('/api/status', (req: Request, res: Response) => {
  res.json({
    status: 'running',
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
    memory: process.memoryUsage(),
    version: '1.0.0',
    node_version: process.version
  });
});

// ============================================
// Authentication API Endpoints
// ============================================

// POST /api/auth/register - User registration
app.post('/api/auth/register', async (req: Request, res: Response) => {
  const { username, password } = req.body;

  try {
    const user = await register(username, password);
    res.json({
      success: true,
      user: {
        id: user.id,
        username: user.username,
        createdAt: user.createdAt,
      },
    });
  } catch (error) {
    if (error instanceof AuthError) {
      if (error.code === 'USERNAME_EXISTS') {
        res.status(409).json({ error: error.message });
      } else {
        res.status(400).json({ error: error.message });
      }
    } else {
      res.status(500).json({ error: 'Registration failed' });
    }
  }
});

// POST /api/auth/login - User login
app.post('/api/auth/login', async (req: Request, res: Response) => {
  const { username, password } = req.body;

  try {
    const session = await login(username, password);
    res.json({
      success: true,
      token: session.token,
      expiresAt: session.expiresAt,
    });
  } catch (error) {
    if (error instanceof AuthError) {
      res.status(401).json({ error: error.message });
    } else {
      res.status(500).json({ error: 'Login failed' });
    }
  }
});

// POST /api/auth/logout - User logout
app.post('/api/auth/logout', authMiddleware, async (req: Request, res: Response) => {
  const authHeader = req.headers.authorization;
  const token = authHeader?.split(' ')[1];

  if (token) {
    await logout(token);
  }

  res.json({ success: true });
});

// GET /api/auth/me - Get current user info
app.get('/api/auth/me', authMiddleware, async (req: Request, res: Response) => {
  const user = req.user!;
  res.json({
    success: true,
    user: {
      id: user.id,
      username: user.username,
      createdAt: user.createdAt,
    },
  });
});

// ============================================
// Mailbox Management API Endpoints
// ============================================

// GET /api/mailboxes - List user mailboxes
app.get('/api/mailboxes', authMiddleware, async (req: Request, res: Response) => {
  const userId = req.user!.id;

  try {
    const mailboxes = await getMailboxes(userId);
    // Return mailboxes without exposing encrypted passwords
    const safeMailboxes = mailboxes.map(m => ({
      id: m.id,
      email: m.email,
      provider: m.provider || 'yahoo', // Default to yahoo for backward compatibility
      addedAt: m.addedAt,
      lastUsed: m.lastUsed,
    }));
    res.json({ success: true, mailboxes: safeMailboxes });
  } catch (error) {
    if (error instanceof StorageError) {
      res.status(500).json({ error: error.message });
    } else {
      res.status(500).json({ error: 'Failed to retrieve mailboxes' });
    }
  }
});

// POST /api/mailboxes - Add new mailbox
app.post('/api/mailboxes', authMiddleware, async (req: Request, res: Response) => {
  const userId = req.user!.id;
  const { email, password, provider } = req.body;

  try {
    const mailbox = await saveMailbox(userId, { email, password, provider });
    // Return mailbox without exposing encrypted password
    res.json({
      success: true,
      mailbox: {
        id: mailbox.id,
        email: mailbox.email,
        provider: mailbox.provider,
        addedAt: mailbox.addedAt,
      },
    });
  } catch (error) {
    if (error instanceof ValidationError) {
      res.status(400).json({ error: error.message });
    } else if (error instanceof StorageError) {
      res.status(500).json({ error: error.message });
    } else {
      res.status(500).json({ error: 'Failed to save mailbox' });
    }
  }
});

// PUT /api/mailboxes/:id - Update mailbox
app.put('/api/mailboxes/:id', authMiddleware, async (req: Request, res: Response) => {
  const userId = req.user!.id;
  const mailboxId = req.params.id;
  const { email, password, provider } = req.body;

  try {
    const mailbox = await updateMailbox(userId, mailboxId, { email, password, provider });
    // Return mailbox without exposing encrypted password
    res.json({
      success: true,
      mailbox: {
        id: mailbox.id,
        email: mailbox.email,
        provider: mailbox.provider,
        addedAt: mailbox.addedAt,
        lastUsed: mailbox.lastUsed,
      },
    });
  } catch (error) {
    if (error instanceof ValidationError) {
      res.status(400).json({ error: error.message });
    } else if (error instanceof StorageError && error.code === 'NOT_FOUND') {
      res.status(404).json({ error: `Resource not found: ${mailboxId}` });
    } else if (error instanceof StorageError) {
      res.status(500).json({ error: error.message });
    } else {
      res.status(500).json({ error: 'Failed to update mailbox' });
    }
  }
});

// DELETE /api/mailboxes/:id - Delete mailbox
app.delete('/api/mailboxes/:id', authMiddleware, async (req: Request, res: Response) => {
  const userId = req.user!.id;
  const mailboxId = req.params.id;

  try {
    await deleteMailbox(userId, mailboxId);
    res.json({ success: true });
  } catch (error) {
    if (error instanceof StorageError && error.code === 'NOT_FOUND') {
      res.status(404).json({ error: `Resource not found: ${mailboxId}` });
    } else if (error instanceof StorageError) {
      res.status(500).json({ error: error.message });
    } else {
      res.status(500).json({ error: 'Failed to delete mailbox' });
    }
  }
});

// GET /api/mailboxes/:id/password - Get decrypted password for a mailbox (for auto-fill)
app.get('/api/mailboxes/:id/password', authMiddleware, async (req: Request, res: Response) => {
  const userId = req.user!.id;
  const mailboxId = req.params.id;

  try {
    const mailboxes = await getMailboxes(userId);
    const mailbox = mailboxes.find(m => m.id === mailboxId);

    if (!mailbox) {
      res.status(404).json({ error: `Resource not found: ${mailboxId}` });
      return;
    }

    const password = decryptPassword(mailbox.encryptedPassword);
    res.json({ success: true, email: mailbox.email, password });
  } catch (error) {
    if (error instanceof StorageError) {
      res.status(500).json({ error: error.message });
    } else {
      res.status(500).json({ error: 'Failed to retrieve password' });
    }
  }
});

// ============================================
// Pattern History API Endpoints
// ============================================

// GET /api/patterns - List user patterns
app.get('/api/patterns', authMiddleware, async (req: Request, res: Response) => {
  const userId = req.user!.id;

  try {
    const patterns = await getPatterns(userId);
    res.json({ success: true, patterns });
  } catch (error) {
    if (error instanceof StorageError) {
      res.status(500).json({ error: error.message });
    } else {
      res.status(500).json({ error: 'Failed to retrieve patterns' });
    }
  }
});

// POST /api/patterns - Save new pattern
app.post('/api/patterns', authMiddleware, async (req: Request, res: Response) => {
  const userId = req.user!.id;
  const { patternName, subjectPattern, regexPattern, regexFlags, tags } = req.body;

  try {
    const pattern = await savePattern(userId, { patternName, subjectPattern, regexPattern, regexFlags, tags });
    res.json({ success: true, pattern });
  } catch (error) {
    if (error instanceof ValidationError) {
      res.status(400).json({ error: error.message });
    } else if (error instanceof StorageError) {
      res.status(500).json({ error: error.message });
    } else {
      res.status(500).json({ error: 'Failed to save pattern' });
    }
  }
});

// DELETE /api/patterns/:id - Delete pattern
app.delete('/api/patterns/:id', authMiddleware, async (req: Request, res: Response) => {
  const userId = req.user!.id;
  const patternId = req.params.id;

  try {
    await deletePattern(userId, patternId);
    res.json({ success: true });
  } catch (error) {
    if (error instanceof StorageError && error.code === 'NOT_FOUND') {
      res.status(404).json({ error: `Resource not found: ${patternId}` });
    } else if (error instanceof StorageError) {
      res.status(500).json({ error: error.message });
    } else {
      res.status(500).json({ error: 'Failed to delete pattern' });
    }
  }
});

// PUT /api/patterns/:id - Update pattern
app.put('/api/patterns/:id', authMiddleware, async (req: Request, res: Response) => {
  const userId = req.user!.id;
  const patternId = req.params.id;
  const { patternName, subjectPattern, regexPattern, regexFlags, tags } = req.body;

  try {
    const pattern = await updatePattern(userId, patternId, { patternName, subjectPattern, regexPattern, regexFlags, tags });
    res.json({ success: true, pattern });
  } catch (error) {
    if (error instanceof ValidationError) {
      res.status(400).json({ error: error.message });
    } else if (error instanceof StorageError && error.code === 'NOT_FOUND') {
      res.status(404).json({ error: `Resource not found: ${patternId}` });
    } else if (error instanceof StorageError) {
      res.status(500).json({ error: error.message });
    } else {
      res.status(500).json({ error: 'Failed to update pattern' });
    }
  }
});

// POST /api/patterns/:id/use - Update pattern last used timestamp
app.post('/api/patterns/:id/use', authMiddleware, async (req: Request, res: Response) => {
  const userId = req.user!.id;
  const patternId = req.params.id;

  try {
    await updatePatternLastUsed(userId, patternId);
    res.json({ success: true });
  } catch (error) {
    if (error instanceof StorageError && error.code === 'NOT_FOUND') {
      res.status(404).json({ error: `Resource not found: ${patternId}` });
    } else if (error instanceof StorageError) {
      res.status(500).json({ error: error.message });
    } else {
      res.status(500).json({ error: 'Failed to update pattern' });
    }
  }
});

// PUT /api/patterns/:id/use - Update pattern last used timestamp
// Requirements: 5.4
app.put('/api/patterns/:id/use', authMiddleware, async (req: Request, res: Response) => {
  const userId = req.user!.id;
  const patternId = req.params.id;

  try {
    await updatePatternLastUsed(userId, patternId);
    res.json({ success: true });
  } catch (error) {
    if (error instanceof StorageError && error.code === 'NOT_FOUND') {
      res.status(404).json({ error: `Resource not found: ${patternId}` });
    } else if (error instanceof StorageError) {
      res.status(500).json({ error: error.message });
    } else {
      res.status(500).json({ error: 'Failed to update pattern' });
    }
  }
});

// Connect endpoint - supports Yahoo and Gmail
app.post('/api/connect', async (req, res) => {
  const { email, password, provider: requestedProvider } = req.body;

  if (!email || !password) {
    return res.status(400).json({ error: 'Email and password required' });
  }

  // Detect or use specified provider
  const provider: EmailProvider = requestedProvider || detectEmailProvider(email);
  const imapSettings = getIMAPSettings(provider);

  const connector = new IMAPConnector(provider);
  const config: IMAPConfig = {
    email,
    password,
    host: imapSettings.host,
    port: imapSettings.port,
    tls: imapSettings.tls,
  };

  try {
    const result = await connector.connect(config);
    if (result.success && result.connection) {
      const sessionId = uuidv4();
      const now = Date.now();
      connections.set(sessionId, {
        connector,
        connection: result.connection,
        email,
        password,
        provider,
        createdAt: now,
        lastActivity: now,
        healthFailureLogged: false,
      });

      const folders = await connector.listFolders();
      res.json({ success: true, sessionId, folders, provider });
    } else {
      res.status(401).json({ error: result.error || 'Connection failed' });
    }
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Unknown error' });
  }
});


// Disconnect endpoint
app.post('/api/disconnect', async (req, res) => {
  const { sessionId } = req.body;

  if (typeof sessionId !== 'string' || sessionId.length === 0) {
    return res.json({ success: true });
  }

  // Wait for any in-flight operation on this session before tearing down.
  await sessionLocks.runExclusive(sessionId, async () => {
    const session = connections.get(sessionId);
    if (session) {
      await session.connector.disconnect();
      connections.delete(sessionId);
    }
  });

  res.json({ success: true });
});

// Count emails endpoint with timeout and auto-reconnect
app.post('/api/count', async (req, res) => {
  const { sessionId, filter } = req.body;
  await runWithSession(req, res, sessionId, async (session, isAborted) => {
    const fetcher = new EmailFetcher();
    const fetchFilter: FetchFilter = {
      folder: filter.folder || 'INBOX',
      dateFrom: filter.dateFrom ? new Date(filter.dateFrom) : undefined,
      dateTo: filter.dateTo ? new Date(filter.dateTo) : undefined,
      sender: filter.sender || undefined,
      subject: filter.subject || undefined,
    };

    console.log(`[Count] Starting count with filter: ${JSON.stringify(fetchFilter)}`);

    let timeoutId: NodeJS.Timeout | undefined;
    let timedOut = false;

    try {
      const countPromise = fetcher.count(session.connection, fetchFilter);
      // A timed-out count may reject later; keep it handled.
      void countPromise.catch(() => undefined);
      const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutId = setTimeout(() => {
          timedOut = true;
          reject(new Error('Count operation timed out after 30 seconds'));
        }, 30000);
      });

      try {
        const count = await Promise.race([countPromise, timeoutPromise]);
        console.log(`[Count] Found ${count} emails`);
        res.json({ count });
      } finally {
        if (timeoutId) {
          clearTimeout(timeoutId);
        }
      }

      if (timedOut) {
        // Defensive: a resolved race after the flag flipped should not reuse
        // a connection that may still have the old command in flight.
        session.connector.forceClose();
      }
    } catch (error) {
      console.error('[Count] Error:', error);
      if (timedOut) {
        // The IMAP command is still running on a connection we are about to
        // abandon; close it so the next queued request reconnects cleanly.
        session.connector.forceClose();
      }
      if (!res.headersSent) {
        res.status(500).json({ error: error instanceof Error ? error.message : 'Unknown error' });
      }
    }
  });
});

// Preview first email endpoint
app.post('/api/preview', async (req, res) => {
  const { sessionId, filter, useBrowserViewContent = false, stripHtml = false } = req.body;
  await runWithSession(req, res, sessionId, async (session, isAborted) => {
    const fetcher = new EmailFetcher();
    const parser = new EmailParser();

    const fetchFilter: FetchFilter = {
      folder: filter.folder || 'INBOX',
      dateFrom: filter.dateFrom ? new Date(filter.dateFrom) : undefined,
      dateTo: filter.dateTo ? new Date(filter.dateTo) : undefined,
      sender: filter.sender || undefined,
      subject: filter.subject || undefined,
    };

    try {
      console.log('[Preview] Fetching first email...');
      const emails = await fetcher.fetchLimited(session.connection, fetchFilter, 1);

      if (emails.length === 0) {
        console.log('[Preview] No emails found');
        return res.json({ content: null });
      }

      const rawEmail = emails[0];
      console.log('[Preview] Parsing email...');
      const parsed = await parser.parse(Buffer.from(rawEmail.body), rawEmail.uid);

      // Build the searchable text, optionally pulling content from browser-view links
      const searchableText = await resolveBrowserViewSearchableText(
        parsed.textContent,
        parsed.htmlContent,
        parser,
        useBrowserViewContent
      );

      // Preview content respects the stripHtml toggle.
      // - stripHtml=true  -> force strip the merged text once more for a clean view
      // - stripHtml=false -> show the raw searchable text as-is (current default behavior)
      const content = stripHtml ? parser.stripHtml(searchableText) : searchableText;

      console.log(
        `[Preview] Done. Content length: ${content.length}, StripHtml: ${stripHtml}, BrowserView: ${useBrowserViewContent}`
      );
      return res.json({
        subject: parsed.subject,
        from: parsed.from,
        date: parsed.date.toISOString(),
        content: content,
        contentLength: content.length,
        // Whether browser-view links were actually fetched, so the UI can show a hint
        browserViewUsed: useBrowserViewContent,
      });
    } catch (error) {
      console.error('[Preview] Error:', error);
      res.status(500).json({ error: error instanceof Error ? error.message : 'Unknown error' });
    }
  });
});


// Extract endpoint - batch processing with auto-reconnect and resume capability
app.post('/api/extract', async (req, res) => {
  const { sessionId, filter, pattern, stripHtml, useBrowserViewContent = false, delayMs = 100, skipCount = 0 } = req.body;

  if (typeof sessionId !== 'string' || !connections.has(sessionId)) {
    return res.status(400).json({ error: 'Not connected' });
  }

  const isAborted = createAbortGuard(req, res);
  const fetcher = new EmailFetcher();
  const parser = new EmailParser();
  const extractor = new RegexExtractor();

  const fetchFilter: FetchFilter = {
    folder: filter.folder || 'INBOX',
    dateFrom: filter.dateFrom ? new Date(filter.dateFrom) : undefined,
    dateTo: filter.dateTo ? new Date(filter.dateTo) : undefined,
    sender: filter.sender || undefined,
    subject: filter.subject || undefined,
  };

  const extractionPattern: ExtractionPattern = {
    name: pattern.name || 'default',
    pattern: pattern.pattern,
    flags: pattern.flags || 'g',
  };

  console.log(`[Extract] Starting extraction with pattern: ${pattern.pattern}`);
  console.log(`[Extract] Filter: ${JSON.stringify(fetchFilter)}`);
  console.log(
    `[Extract] Delay: ${delayMs}ms, StripHtml: ${stripHtml}, BrowserView: ${useBrowserViewContent}, Skip: ${skipCount}`
  );

  // Reconnect with exponential backoff. The actual disconnect/connect runs
  // under the session lock; the wait happens outside it.
  const reconnect = async (attempt: number): Promise<boolean> => {
    console.log(`[Extract] Attempting to reconnect (attempt ${attempt})...`);

    const baseDelay = 2000;
    const maxDelay = 30000;
    const delay = Math.min(baseDelay * Math.pow(2, attempt - 1), maxDelay);

    console.log(`[Extract] Waiting ${delay}ms before reconnect...`);
    await new Promise(resolve => setTimeout(resolve, delay));

    if (isAborted()) {
      return false;
    }

    const ok = await forceReconnectSession(sessionId);
    if (ok) {
      console.log('[Extract] Reconnected successfully');
    } else {
      console.log('[Extract] Reconnection failed');
    }
    return ok;
  };

  try {
    // Step 1: Get all matching UIDs first
    console.log('[Extract] Getting matching UIDs...');

    let allUIDs: number[];
    try {
      const locked = await withSessionLock(sessionId, session =>
        fetcher.getMatchingUIDs(session.connection, fetchFilter)
      );
      if (!locked.ok) {
        throw new Error('Not connected');
      }
      allUIDs = locked.value;
    } catch (error) {
      // Try reconnect and retry
      console.log('[Extract] Failed to get UIDs, attempting reconnect...');
      if (await reconnect(1)) {
        const retry = await withSessionLock(sessionId, session =>
          fetcher.getMatchingUIDs(session.connection, fetchFilter)
        );
        if (!retry.ok) {
          throw new Error('Failed to get email list: connection lost');
        }
        allUIDs = retry.value;
      } else {
        throw new Error('Failed to get email list: connection lost');
      }
    }

    if (isAborted()) {
      console.log('[Extract] Client disconnected before processing started');
      return;
    }

    const originalTotal = allUIDs.length;
    console.log(`[Extract] Found ${originalTotal} emails total`);

    // Apply skip if specified (for resume functionality)
    if (skipCount > 0 && skipCount < allUIDs.length) {
      allUIDs = allUIDs.slice(skipCount);
      console.log(`[Extract] Skipping first ${skipCount} emails, processing remaining ${allUIDs.length}`);
    }

    const totalCount = allUIDs.length;
    const results: CompactExtractionResult[] = [];
    let processed = 0;
    let errors = 0;
    let totalMatches = 0;

    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Transfer-Encoding', 'chunked');
    res.write(JSON.stringify({ type: 'init', total: totalCount, originalTotal, skipped: skipCount }) + '\n');

    if (isAborted()) {
      console.log('[Extract] Client disconnected after init');
      return;
    }

    if (totalCount === 0) {
      console.log('[Extract] No emails to process');
      res.write(JSON.stringify({ type: 'complete', results: [], processed: 0, errors: 0, totalMatches: 0 }) + '\n');
      res.end();
      return;
    }

    console.log('[Extract] Starting batch processing...');

    // Step 2: Process emails in batches with auto-reconnect
    const batchSize = 20; // Smaller batches for better reliability
    const maxReconnectAttempts = 5;
    let reconnectAttempts = 0;

    for (let i = 0; i < allUIDs.length; i += batchSize) {
      if (isAborted()) {
        console.log('[Extract] Client disconnected, stopping before next batch');
        return;
      }

      const batchUIDs = allUIDs.slice(i, i + batchSize);
      const batchStart = i;
      const batchEnd = Math.min(i + batchSize, allUIDs.length);

      console.log(`[Extract] Processing batch ${Math.floor(i / batchSize) + 1}: UIDs ${batchStart + 1}-${batchEnd} of ${totalCount}`);

      let batchEmails: any[] = [];
      let fetchSuccess = false;

      // Try to fetch batch with retry. Each fetch holds the session lock, so
      // NOOP/watchdog and other requests can never interleave with it.
      for (let attempt = 0; attempt < 3 && !fetchSuccess; attempt++) {
        if (isAborted()) {
          console.log('[Extract] Client disconnected, stopping batch fetch');
          return;
        }

        try {
          const locked = await withSessionLock(sessionId, session =>
            fetcher.fetchByUIDs(session.connection, fetchFilter.folder || 'INBOX', batchUIDs)
          );
          if (!locked.ok) {
            throw new Error('Session not connected');
          }
          batchEmails = locked.value;
          fetchSuccess = true;
          reconnectAttempts = 0; // Reset on success
        } catch (error) {
          console.error(`[Extract] Batch fetch attempt ${attempt + 1} failed:`, error);

          if (attempt < 2) {
            // Try to reconnect with exponential backoff
            reconnectAttempts++;
            if (reconnectAttempts > maxReconnectAttempts) {
              throw new Error(`Max reconnect attempts (${maxReconnectAttempts}) reached`);
            }

            console.log(`[Extract] Reconnect attempt ${reconnectAttempts}/${maxReconnectAttempts}`);
            if (!await reconnect(reconnectAttempts)) {
              throw new Error('Failed to reconnect to mail server');
            }
          }
        }
      }

      if (!fetchSuccess) {
        // Mark all UIDs in this batch as errors
        for (const uid of batchUIDs) {
          if (isAborted()) {
            return;
          }
          errors++;
          processed++;
          res.write(JSON.stringify({
            type: 'progress',
            processed,
            total: totalCount,
            error: 'Failed to fetch email after multiple attempts'
          }) + '\n');
        }
        continue;
      }

      // Process each email in the batch
      for (const rawEmail of batchEmails) {
        if (isAborted()) {
          console.log('[Extract] Client disconnected, stopping before next email');
          return;
        }

        try {
          const parsed = await parser.parse(Buffer.from(rawEmail.body), rawEmail.uid);
          const searchableText = await resolveBrowserViewSearchableText(
            parsed.textContent,
            parsed.htmlContent,
            parser,
            useBrowserViewContent
          );
          const result = extractor.extract({ ...parsed, searchableText }, extractionPattern, stripHtml);
          results.push(compactExtractionResult(result));

          const matchCount = result.matches.length;
          totalMatches += matchCount;

          processed++;

          if (isAborted()) {
            return;
          }

          res.write(JSON.stringify({
            type: 'progress',
            processed,
            total: totalCount,
            matches: result.matches.map(m => ({
              fullMatch: m.fullMatch,
              groups: m.groups,
              subject: result.email.subject,
              from: result.email.from,
              to: result.email.to,
              date: result.email.date
            }))
          }) + '\n');

        } catch (error) {
          errors++;
          processed++;
          console.error(`[Extract] Error processing email:`, error);
          if (isAborted()) {
            return;
          }
          res.write(JSON.stringify({
            type: 'progress',
            processed,
            total: totalCount,
            error: error instanceof Error ? error.message : 'Unknown error'
          }) + '\n');
        }
      }

      // Log progress every few batches
      if ((i / batchSize) % 5 === 0) {
        console.log(`[Extract] Progress: ${processed}/${totalCount} emails, ${totalMatches} matches, ${errors} errors`);
      }

      // Delay between batches
      if (delayMs > 0 && i + batchSize < allUIDs.length) {
        await new Promise(resolve => setTimeout(resolve, delayMs));
      }
    }

    if (isAborted()) {
      console.log('[Extract] Client disconnected, skipping complete payload');
      return;
    }

    console.log(`[Extract] Complete: ${processed} emails, ${totalMatches} matches, ${errors} errors`);
    res.write(JSON.stringify({ type: 'complete', results, processed, errors, totalMatches }) + '\n');
    res.end();
  } catch (error) {
    console.error('[Extract] Endpoint error:', error);
    if (!isAborted()) {
      sendStreamError(res, error);
    }
  }
});

// Export endpoint
app.post('/api/export', async (req, res) => {
  const { results, format } = req.body;

  try {
    if (format === 'csv') {
      const exporter = new CSVExporter();
      const csv = exporter.serialize(results);
      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', 'attachment; filename=extraction.csv');
      res.send(csv);
    } else {
      res.status(400).json({ error: 'Only CSV export supported in web UI' });
    }
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : 'Unknown error' });
  }
});


// Auto-generate regex from target string endpoint
// Requirements: 3.1, 3.3
app.post('/api/regex/generate', async (req, res) => {
  const { targetString, emailContent } = req.body;

  if (!targetString) {
    return res.status(400).json({ error: 'Target string is required' });
  }

  console.log(`[RegexGen] Target string: "${targetString}"`);
  if (emailContent) {
    console.log(`[RegexGen] Email content length: ${emailContent.length}`);
  }

  try {
    // Use the generateFromTarget function from regex-generator.ts
    const generated = generateFromTarget(targetString);

    // Build patterns array for frontend compatibility
    // Convert suggestions to patterns format expected by frontend
    const patterns: Array<{
      pattern: string;
      flags: string;
      name: string;
      description: string;
    }> = [];

    // Add suggestions as patterns
    if (generated.suggestions && generated.suggestions.length > 0) {
      generated.suggestions.forEach((suggestion, idx) => {
        patterns.push({
          pattern: suggestion.pattern,
          flags: 'gi', // Default to global + case-insensitive for alphanumeric patterns
          name: `建议规则 ${idx + 1}`,
          description: suggestion.description,
        });
      });
    }

    // Always add literal pattern as the last option
    patterns.push({
      pattern: generated.literal,
      flags: 'g',
      name: '字面匹配',
      description: '精确匹配目标字符串',
    });

    // Build response
    const response: {
      patterns: typeof patterns;
      literal: string;
      suggestions: typeof generated.suggestions;
      targetString: string;
      context?: string;
      foundAt?: number;
    } = {
      patterns,
      literal: generated.literal,
      suggestions: generated.suggestions,
      targetString,
    };

    // If email content is provided, find context around the target
    if (emailContent) {
      let index = emailContent.indexOf(targetString);

      // If not found, try case-insensitive search
      if (index === -1) {
        const lowerContent = emailContent.toLowerCase();
        const lowerTarget = targetString.toLowerCase();
        index = lowerContent.indexOf(lowerTarget);
      }

      if (index !== -1) {
        response.foundAt = index;
        const contextStart = Math.max(0, index - 100);
        const contextEnd = Math.min(emailContent.length, index + targetString.length + 100);
        response.context = emailContent.substring(contextStart, contextEnd);
      } else {
        response.context = '(目标字符串未在邮件中找到)';
        response.foundAt = -1;
      }
    }

    console.log(`[RegexGen] Generated literal: ${generated.literal}`);
    console.log(`[RegexGen] Generated ${patterns.length} patterns (including ${generated.suggestions.length} suggestions)`);

    res.json(response);
  } catch (error) {
    console.error('[RegexGen] Error:', error);
    res.status(500).json({ error: error instanceof Error ? error.message : 'Unknown error' });
  }
});


// Validate regex syntax endpoint (simple validation without email connection)
// Requirements: 3.5, 4.4
app.post('/api/regex/validate-syntax', async (req, res) => {
  const { pattern, flags = '' } = req.body;

  if (!pattern) {
    return res.status(400).json({ error: 'Regex pattern is required' });
  }

  console.log(`[RegexValidate] Pattern: "${pattern}", Flags: "${flags}"`);

  try {
    const result = validateRegex(pattern, flags);

    console.log(`[RegexValidate] Valid: ${result.valid}`);
    if (!result.valid) {
      console.log(`[RegexValidate] Error: ${result.error}`);
    }

    res.json(result);
  } catch (error) {
    console.error('[RegexValidate] Error:', error);
    res.status(500).json({ error: error instanceof Error ? error.message : 'Unknown error' });
  }
});


// Test regex against content endpoint
// Requirements: 4.3
app.post('/api/regex/test', async (req, res) => {
  const { pattern, flags = 'g', content } = req.body;

  if (!pattern) {
    return res.status(400).json({ error: 'Regex pattern is required' });
  }

  if (!content) {
    return res.status(400).json({ error: 'Content is required' });
  }

  console.log(`[RegexTest] Pattern: "${pattern}", Flags: "${flags}"`);
  console.log(`[RegexTest] Content length: ${content.length}`);

  try {
    // First validate the regex
    const validation = validateRegex(pattern, flags);
    if (!validation.valid) {
      return res.status(400).json({
        error: validation.error || 'Invalid regex pattern',
        valid: false
      });
    }

    // Test the regex against content
    const result = testRegexMatch(pattern, flags, content);

    console.log(`[RegexTest] Found ${result.matches.length} matches`);

    res.json({
      valid: true,
      matches: result.matches,
      positions: result.positions,
      matchCount: result.matches.length
    });
  } catch (error) {
    console.error('[RegexTest] Error:', error);
    res.status(500).json({ error: error instanceof Error ? error.message : 'Unknown error' });
  }
});


// Validate regex against multiple emails endpoint
app.post('/api/regex/validate', async (req, res) => {
  const { sessionId, filter, pattern, stripHtml, useBrowserViewContent = false, count = 3 } = req.body;
  await runWithSession(req, res, sessionId, async (session, isAborted) => {
    const fetcher = new EmailFetcher();
    const parser = new EmailParser();
    const extractor = new RegexExtractor();

    const fetchFilter: FetchFilter = {
      folder: filter.folder || 'INBOX',
      dateFrom: filter.dateFrom ? new Date(filter.dateFrom) : undefined,
      dateTo: filter.dateTo ? new Date(filter.dateTo) : undefined,
      sender: filter.sender || undefined,
      subject: filter.subject || undefined,
    };

    const extractionPattern: ExtractionPattern = {
      name: pattern.name || 'test',
      pattern: pattern.pattern,
      flags: pattern.flags || 'g',
    };

    try {
      console.log(`[Validate] Starting validation for pattern: ${pattern.pattern}`);
      console.log(`[Validate] Filter: ${JSON.stringify(fetchFilter)}`);
      console.log(`[Validate] Fetching ${count} emails...`);

      const rawEmails = await fetcher.fetchLimited(session.connection, fetchFilter, count);
      console.log(`[Validate] Fetched ${rawEmails.length} emails`);

      const results: any[] = [];

      for (let i = 0; i < rawEmails.length; i++) {
        const rawEmail = rawEmails[i];
        try {
          console.log(`[Validate] Processing email ${i + 1}/${rawEmails.length}: ${rawEmail.subject?.substring(0, 50)}...`);

          const parsed = await parser.parse(Buffer.from(rawEmail.body), rawEmail.uid);
          const searchableText = await resolveBrowserViewSearchableText(
            parsed.textContent,
            parsed.htmlContent,
            parser,
            useBrowserViewContent
          );
          const result = extractor.extract({ ...parsed, searchableText }, extractionPattern, stripHtml);

          console.log(`[Validate] Found ${result.matches.length} matches`);

          results.push({
            subject: parsed.subject,
            from: parsed.from,
            date: parsed.date.toISOString(),
            matches: result.matches.slice(0, 10),
            matchCount: result.matches.length
          });
        } catch (error) {
          console.error(`[Validate] Error for email ${rawEmail.uid}:`, error);
          results.push({
            subject: rawEmail.subject || 'Error',
            error: error instanceof Error ? error.message : 'Unknown error',
            matchCount: 0
          });
        }
      }

      const successCount = results.filter(r => r.matchCount > 0).length;
      const totalMatches = results.reduce((sum, r) => sum + (r.matchCount || 0), 0);

      console.log(`[Validate] Complete: ${results.length} emails, ${successCount} successful, ${totalMatches} matches`);

      res.json({
        results,
        summary: {
          tested: results.length,
          successful: successCount,
          totalMatches,
          successRate: results.length > 0 ? Math.round((successCount / results.length) * 100) : 0
        }
      });
    } catch (error) {
      console.error('[Validate] Endpoint error:', error);
      res.status(500).json({ error: error instanceof Error ? error.message : 'Unknown error' });
    }
  });
});

// Delete emails matching filter with streaming progress
app.post('/api/delete', async (req, res) => {
  const { sessionId, filter } = req.body;
  await runWithSession(req, res, sessionId, async (session, isAborted) => {
    const deleter = new EmailDeleter();
    const fetchFilter: FetchFilter = {
      folder: filter.folder || 'INBOX',
      dateFrom: filter.dateFrom ? new Date(filter.dateFrom) : undefined,
      dateTo: filter.dateTo ? new Date(filter.dateTo) : undefined,
      sender: filter.sender || undefined,
      subject: filter.subject || undefined,
    };

    try {
      console.log(`[Delete] Starting deletion with filter: ${JSON.stringify(fetchFilter)}`);

      // First count matching emails
      const uids = await deleter.getMatchingUIDs(session.connection, fetchFilter);
      console.log(`[Delete] Found ${uids.length} emails to delete`);

      if (uids.length === 0) {
        return res.json({ deleted: 0, errors: 0, message: '没有找到匹配的邮件' });
      }

      // For large deletions (>100), use streaming response
      if (uids.length > 100) {
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Transfer-Encoding', 'chunked');

        // Send init message
        const initMsg = { type: 'init', total: uids.length };
        res.write(JSON.stringify(initMsg) + '\n');

        // Delete emails with progress callback. Reuse the UIDs we already
        // fetched instead of running the IMAP search a second time.
        const result = await deleter.deleteEmails(
          session.connection,
          fetchFilter,
          (deleted, total) => {
            if (isAborted()) {
              return;
            }
            const percent = Math.round((deleted / total) * 100);
            const progress = { type: 'progress', deleted, total, percent };
            res.write(JSON.stringify(progress) + '\n');
          },
          { uids, shouldAbort: isAborted }
        );

        console.log(`[Delete] Deleted ${result.deleted} emails, ${result.errors} errors`);

        if (isAborted()) {
          return;
        }

        const finalResult = {
          type: 'complete',
          deleted: result.deleted,
          errors: result.errors,
          message: `成功删除 ${result.deleted} 封邮件${result.errors > 0 ? `，${result.errors} 封失败` : ''}`
        };
        res.write(JSON.stringify(finalResult) + '\n');
        res.end();
      } else {
        // For small deletions, use regular response
        const result = await deleter.deleteEmails(
          session.connection,
          fetchFilter,
          undefined,
          { uids, shouldAbort: isAborted }
        );
        console.log(`[Delete] Deleted ${result.deleted} emails, ${result.errors} errors`);

        if (isAborted()) {
          return;
        }

        res.json({
          deleted: result.deleted,
          errors: result.errors,
          message: `成功删除 ${result.deleted} 封邮件${result.errors > 0 ? `，${result.errors} 封失败` : ''}`
        });
      }
    } catch (error) {
      console.error('[Delete] Error:', error);
      sendStreamError(res, error);
    }
  });
});

// Empty trash folder with streaming progress and auto-reconnect
app.post('/api/empty-trash', async (req, res) => {
  const { sessionId } = req.body;
  await runWithSession(req, res, sessionId, async (session, isAborted) => {
    const deleter = new EmailDeleter();
    const maxReconnectAttempts = 5;
    let reconnectAttempts = 0;

    try {
      console.log('[EmptyTrash] Starting...');

      // First get trash folder and count
      const trashFolder = await deleter.getTrashFolderName(session.connection);

      if (!trashFolder) {
        return res.json({ deleted: 0, errors: 0, message: '未找到回收站文件夹' });
      }

      const status = await session.connection.status(trashFolder, { messages: true });
      const initialCount = status.messages || 0;

      console.log(`[EmptyTrash] Found ${initialCount} emails in Trash`);

      if (initialCount === 0) {
        return res.json({ deleted: 0, errors: 0, message: '回收站已经是空的' });
      }

      // Always use streaming for trash operations
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Transfer-Encoding', 'chunked');
      res.write(JSON.stringify({ type: 'init', total: initialCount }) + '\n');

      let totalDeleted = 0;
      let totalErrors = 0;

      // Helper function to reconnect
      const reconnect = async (): Promise<boolean> => {
        if (isAborted()) {
          return false;
        }
        if (reconnectAttempts >= maxReconnectAttempts) {
          console.log('[EmptyTrash] Max reconnect attempts reached');
          return false;
        }

        reconnectAttempts++;
        console.log(`[EmptyTrash] Reconnecting... attempt ${reconnectAttempts}/${maxReconnectAttempts}`);

        if (!isAborted()) {
          res.write(JSON.stringify({
            type: 'reconnecting',
            attempt: reconnectAttempts,
            maxAttempts: maxReconnectAttempts
          }) + '\n');
        }

        try {
          // Wait before reconnecting
          await new Promise(resolve => setTimeout(resolve, 2000));

          if (isAborted()) {
            return false;
          }

          // We already hold the request-level session lock here, so reconnect
          // directly instead of going through the lock again.
          const connected = await reconnectSessionLocked(sessionId, session);
          if (!connected) {
            return false;
          }

          reconnectAttempts = 0; // Reset on successful reconnect
          return true;
        } catch (error) {
          console.error('[EmptyTrash] Reconnect failed:', error);
          return false;
        }
      };

      // Main deletion loop with reconnect support
      while (true) {
        if (isAborted()) {
          console.log('[EmptyTrash] Client disconnected, stopping');
          break;
        }

        try {
          // Get current trash count to calculate actual progress
          const currentStatus = await session!.connection.status(trashFolder, { messages: true });
          const remainingCount = currentStatus.messages || 0;

          // Calculate deleted based on remaining (more accurate)
          const actualDeleted = initialCount - remainingCount;
          if (actualDeleted > totalDeleted) {
            totalDeleted = actualDeleted;
          }

          if (remainingCount === 0) {
            console.log('[EmptyTrash] Trash is now empty');
            break;
          }

          // Open Trash folder in write mode
          await session!.connection.mailboxOpen(trashFolder, { readOnly: false });

          try {
            // Get all UIDs in Trash
            const uids = await session!.connection.search({}, { uid: true });

            if (uids === false || uids.length === 0) {
              await session!.connection.mailboxClose();
              break;
            }

            console.log(`[EmptyTrash] Found ${uids.length} UIDs to delete`);

            // Process in batches
            const batchSize = 50;
            for (let i = 0; i < uids.length; i += batchSize) {
              if (isAborted()) {
                break;
              }

              const batch = uids.slice(i, i + batchSize);
              const range = batch.join(',');

              try {
                // Permanently delete (EXPUNGE)
                await session!.connection.messageDelete(range, { uid: true });
                totalDeleted += batch.length;

                // Cap at 100%
                const percent = Math.min(100, Math.round((totalDeleted / initialCount) * 100));
                console.log(`[EmptyTrash] Deleted ${totalDeleted}/${initialCount} (${percent}%)`);

                if (!isAborted()) {
                  res.write(JSON.stringify({
                    type: 'progress',
                    deleted: Math.min(totalDeleted, initialCount),
                    total: initialCount,
                    percent
                  }) + '\n');
                }
              } catch (error) {
                const errorMsg = error instanceof Error ? error.message : 'Unknown';
                console.error(`[EmptyTrash] Error deleting batch: ${errorMsg}`);

                // Check if it's a connection error
                if (errorMsg.includes('closed') || errorMsg.includes('disconnect') ||
                    errorMsg.includes('ECONNRESET') || errorMsg.includes('timeout')) {
                  throw error; // Will trigger reconnect
                }

                totalErrors += batch.length;
              }

              // Small delay between batches
              await new Promise(resolve => setTimeout(resolve, 100));
            }

            await session!.connection.mailboxClose();

          } catch (error) {
            // Try to close mailbox if open
            try {
              await session!.connection.mailboxClose();
            } catch (e) {}
            throw error;
          }

          // Check if there are more emails (in case new ones arrived)
          const finalStatus = await session!.connection.status(trashFolder, { messages: true });
          if ((finalStatus.messages || 0) === 0) {
            break;
          }

        } catch (error) {
          const errorMsg = error instanceof Error ? error.message : 'Unknown';
          console.error(`[EmptyTrash] Error: ${errorMsg}`);

          // Try to reconnect
          const reconnected = await reconnect();
          if (!reconnected) {
            // Send interruption message
            const percent = Math.min(100, Math.round((totalDeleted / initialCount) * 100));
            res.write(JSON.stringify({
              type: 'interrupted',
              deleted: Math.min(totalDeleted, initialCount),
              total: initialCount,
              percent,
              error: errorMsg,
              message: `连接中断！已删除 ${Math.min(totalDeleted, initialCount)}/${initialCount} 封邮件。请稍后重试继续清空。`
            }) + '\n');
            res.end();
            return;
          }

          // Continue after reconnect
          console.log('[EmptyTrash] Reconnected, continuing...');
        }
      }

      console.log(`[EmptyTrash] Completed: deleted ${totalDeleted} emails, ${totalErrors} errors`);

      if (isAborted()) {
        return;
      }

      res.write(JSON.stringify({
        type: 'complete',
        deleted: Math.min(totalDeleted, initialCount),
        errors: totalErrors,
        message: `成功清空回收站，永久删除 ${Math.min(totalDeleted, initialCount)} 封邮件${totalErrors > 0 ? `，${totalErrors} 封失败` : ''}`
      }) + '\n');
      res.end();

    } catch (error) {
      console.error('[EmptyTrash] Fatal error:', error);
      if (!isAborted()) {
        sendStreamError(res, error);
      }
    }
  });
});

// Get trash count
app.post('/api/trash-count', async (req, res) => {
  const { sessionId } = req.body;
  await runWithSession(req, res, sessionId, async (session, isAborted) => {
    const deleter = new EmailDeleter();

    try {
      const count = await deleter.getTrashCount(session.connection);
      if (count === -1) {
        // No trash folder found
        res.json({ count: 0, message: '未找到回收站文件夹（此邮箱可能没有回收站或使用不同的名称）' });
      } else {
        res.json({ count });
      }
    } catch (error) {
      console.error('[TrashCount] Error:', error);
      res.status(500).json({ error: error instanceof Error ? error.message : 'Unknown error' });
    }
  });
});

// ============================================
// Email Management API Endpoints
// ============================================

/**
 * Email metadata interface for list responses (without body)
 */
interface EmailMetadata {
  uid: number;
  subject: string;
  sender: string;
  recipient: string;
  date: string;
}

/**
 * POST /api/emails/list - Get email list with metadata only (no body)
 * Supports pagination with page and pageSize params
 * Supports sorting by date with sortOrder param ('asc' or 'desc')
 * Requirements: 6.2, 6.7
 */
app.post('/api/emails/list', async (req, res) => {
  const { sessionId, folder = 'INBOX', page = 1, pageSize = 20, sortOrder = 'desc' } = req.body;
  await runWithSession(req, res, sessionId, async (session, isAborted) => {
    try {
      console.log(`[EmailList] Fetching emails from ${folder}, page ${page}, pageSize ${pageSize}, sortOrder ${sortOrder}`);

      const connection = session.connection;

      // Open the mailbox in read-only mode
      await connection.mailboxOpen(folder, { readOnly: true });

      try {
        // Get total count
        const status = await connection.status(folder, { messages: true });
        const totalCount = status.messages || 0;

        if (totalCount === 0) {
          return res.json({
            success: true,
            emails: [],
            pagination: {
              page,
              pageSize,
              totalCount: 0,
              totalPages: 0
            }
          });
        }

        // Calculate pagination
        const totalPages = Math.ceil(totalCount / pageSize);
        const validPage = Math.max(1, Math.min(page, totalPages));

        // Get all UIDs first (sorted by date, newest first)
        const allUids = await connection.search({}, { uid: true });

        if (allUids === false || allUids.length === 0) {
          return res.json({
            success: true,
            emails: [],
            pagination: {
              page: validPage,
              pageSize,
              totalCount: 0,
              totalPages: 0
            }
          });
        }

        // Sort UIDs based on sortOrder
        // UIDs are generally sequential, so higher UID = newer email
        const sortedUids = sortOrder === 'asc'
          ? [...allUids].sort((a, b) => a - b)  // oldest first
          : [...allUids].sort((a, b) => b - a); // newest first (default)

        // Calculate slice for current page
        const startIndex = (validPage - 1) * pageSize;
        const endIndex = Math.min(startIndex + pageSize, sortedUids.length);
        const pageUids = sortedUids.slice(startIndex, endIndex);

        if (pageUids.length === 0) {
          return res.json({
            success: true,
            emails: [],
            pagination: {
              page: validPage,
              pageSize,
              totalCount,
              totalPages
            }
          });
        }

        // Fetch only envelope data (no body/source)
        const emails: EmailMetadata[] = [];
        const range = pageUids.join(',');

        for await (const message of connection.fetch(range, {
          uid: true,
          envelope: true
        }, { uid: true })) {
          const envelope = message.envelope;
          if (envelope) {
            const fromAddr = envelope.from?.[0];
            const toAddr = envelope.to?.[0];

            emails.push({
              uid: message.uid,
              subject: envelope.subject || '',
              sender: fromAddr?.address || fromAddr?.name || '',
              recipient: toAddr?.address || toAddr?.name || '',
              date: envelope.date ? envelope.date.toISOString() : new Date().toISOString()
            });
          }
        }

        // Sort emails by date based on sortOrder
        emails.sort((a, b) => {
          const dateA = new Date(a.date).getTime();
          const dateB = new Date(b.date).getTime();
          return sortOrder === 'asc' ? dateA - dateB : dateB - dateA;
        });

        console.log(`[EmailList] Returning ${emails.length} emails, page ${validPage}/${totalPages}`);

        res.json({
          success: true,
          emails,
          pagination: {
            page: validPage,
            pageSize,
            totalCount,
            totalPages
          }
        });
      } finally {
        await connection.mailboxClose();
      }
    } catch (error) {
      console.error('[EmailList] Error:', error);
      res.status(500).json({ error: error instanceof Error ? error.message : 'Unknown error' });
    }
  });
});

/**
 * POST /api/emails/search - Search emails by subject pattern with count
 * Supports sorting by date with sortOrder param ('asc' or 'desc')
 * Requirements: 6.3
 */
app.post('/api/emails/search', async (req, res) => {
  const { sessionId, folder = 'INBOX', subjectPattern, page = 1, pageSize = 20, sortOrder = 'desc' } = req.body;

  if (!subjectPattern) {
    return res.status(400).json({ error: 'Subject pattern is required' });
  }

  await runWithSession(req, res, sessionId, async (session, isAborted) => {
    try {
      const connection = session.connection;

      // Open the mailbox in read-only mode
      await connection.mailboxOpen(folder, { readOnly: true });

      try {
        // Try multiple search patterns to handle special characters
        // Some email servers store special quotes, others store regular quotes
        const searchPatterns = [
          subjectPattern,
          // Convert special quotes to regular
          subjectPattern
            .replace(/[\u2018\u2019\u0060\u00B4]/g, "'")
            .replace(/[\u201C\u201D]/g, '"')
            .replace(/[\u2013\u2014]/g, '-'),
          // Convert regular quotes to special (right single quote is most common)
          subjectPattern
            .replace(/'/g, '\u2019')
        ];

        // Remove duplicates
        const uniquePatterns = [...new Set(searchPatterns)];

        let allMatchingUids: number[] = [];

        for (const pattern of uniquePatterns) {
          console.log(`[EmailSearch] Trying pattern: ${pattern}`);
          const searchCriteria = { subject: pattern };
          const matchingUids = await connection.search(searchCriteria, { uid: true });

          if (matchingUids && matchingUids.length > 0) {
            console.log(`[EmailSearch] Found ${matchingUids.length} matches with pattern: ${pattern}`);
            allMatchingUids = [...new Set([...allMatchingUids, ...matchingUids])];
          }
        }

        if (allMatchingUids.length === 0) {
          return res.json({
            success: true,
            emails: [],
            count: 0,
            pagination: {
              page,
              pageSize,
              totalCount: 0,
              totalPages: 0
            }
          });
        }

        // Sort UIDs based on sortOrder
        const sortedUids = sortOrder === 'asc'
          ? [...allMatchingUids].sort((a, b) => a - b)
          : [...allMatchingUids].sort((a, b) => b - a);
        const totalCount = sortedUids.length;
        const totalPages = Math.ceil(totalCount / pageSize);
        const validPage = Math.max(1, Math.min(page, totalPages));

        // Calculate slice for current page
        const startIndex = (validPage - 1) * pageSize;
        const endIndex = Math.min(startIndex + pageSize, sortedUids.length);
        const pageUids = sortedUids.slice(startIndex, endIndex);

        // Fetch only envelope data (no body/source)
        const emails: EmailMetadata[] = [];
        const range = pageUids.join(',');

        for await (const message of connection.fetch(range, {
          uid: true,
          envelope: true
        }, { uid: true })) {
          const envelope = message.envelope;
          if (envelope) {
            const fromAddr = envelope.from?.[0];
            const toAddr = envelope.to?.[0];

            emails.push({
              uid: message.uid,
              subject: envelope.subject || '',
              sender: fromAddr?.address || fromAddr?.name || '',
              recipient: toAddr?.address || toAddr?.name || '',
              date: envelope.date ? envelope.date.toISOString() : new Date().toISOString()
            });
          }
        }

        // Sort emails by date based on sortOrder
        emails.sort((a, b) => {
          const dateA = new Date(a.date).getTime();
          const dateB = new Date(b.date).getTime();
          return sortOrder === 'asc' ? dateA - dateB : dateB - dateA;
        });

        console.log(`[EmailSearch] Found ${totalCount} matching emails, returning page ${validPage}`);

        res.json({
          success: true,
          emails,
          count: totalCount,
          pagination: {
            page: validPage,
            pageSize,
            totalCount,
            totalPages
          }
        });
      } finally {
        await connection.mailboxClose();
      }
    } catch (error) {
      console.error('[EmailSearch] Error:', error);
      res.status(500).json({ error: error instanceof Error ? error.message : 'Unknown error' });
    }
  });
});

/**
 * POST /api/emails/conversations - Get emails grouped by conversation (thread)
 * Groups emails by normalized subject (removing Re:, Fwd:, etc.)
 * Returns conversations sorted by latest email date
 * Supports optional subjectPattern for search filtering
 */
app.post('/api/emails/conversations', async (req, res) => {
  const { sessionId, folder = 'INBOX', page = 1, pageSize = 20, sortOrder = 'desc', subjectPattern } = req.body;
  await runWithSession(req, res, sessionId, async (session, isAborted) => {
    try {
      console.log(`[Conversations] Fetching conversations from ${folder}, page ${page}, pageSize ${pageSize}${subjectPattern ? `, search: ${subjectPattern}` : ''}`);

      const connection = session.connection;

      // Open the mailbox in read-only mode
      await connection.mailboxOpen(folder, { readOnly: true });

      try {
        // Get total count
        const status = await connection.status(folder, { messages: true });
        const totalCount = status.messages || 0;

        if (totalCount === 0) {
          return res.json({
            success: true,
            conversations: [],
            pagination: {
              page,
              pageSize,
              totalCount: 0,
              totalPages: 0
            }
          });
        }

        // Get UIDs - if searching, use subject search criteria
        let allUids: number[] = [];

        if (subjectPattern) {
          // Search with multiple patterns to handle special characters
          const searchPatterns = [
            subjectPattern,
            subjectPattern
              .replace(/[\u2018\u2019\u0060\u00B4]/g, "'")
              .replace(/[\u201C\u201D]/g, '"')
              .replace(/[\u2013\u2014]/g, '-'),
            subjectPattern.replace(/'/g, '\u2019')
          ];

          const uniquePatterns = [...new Set(searchPatterns)];

          for (const pattern of uniquePatterns) {
            console.log(`[Conversations] Searching with pattern: ${pattern}`);
            const matchingUids = await connection.search({ subject: pattern }, { uid: true });
            if (matchingUids && matchingUids.length > 0) {
              allUids = [...new Set([...allUids, ...matchingUids])];
            }
          }

          console.log(`[Conversations] Found ${allUids.length} matching emails`);
        } else {
          const uids = await connection.search({}, { uid: true });
          allUids = uids === false ? [] : uids;
        }

        if (allUids.length === 0) {
          return res.json({
            success: true,
            conversations: [],
            pagination: {
              page: 1,
              pageSize,
              totalCount: 0,
              totalPages: 0
            }
          });
        }

        // Fetch all envelope data to group by conversation
        // For large mailboxes, process in batches to avoid timeout
        const allEmails: Array<{
          uid: number;
          subject: string;
          normalizedSubject: string;
          sender: string;
          recipient: string;
          date: string;
        }> = [];

        const batchSize = 500; // Process 500 emails at a time
        const totalUids = allUids.length;

        console.log(`[Conversations] Processing ${totalUids} emails in batches of ${batchSize}`);

        for (let i = 0; i < totalUids; i += batchSize) {
          const batchUids = allUids.slice(i, i + batchSize);
          const range = batchUids.join(',');

          try {
            for await (const message of connection.fetch(range, {
              uid: true,
              envelope: true
            }, { uid: true })) {
              const envelope = message.envelope;
              if (envelope) {
                const fromAddr = envelope.from?.[0];
                const toAddr = envelope.to?.[0];
                const subject = envelope.subject || '';

                // Normalize subject by removing Re:, Fwd:, RE:, FW:, etc.
                const normalizedSubject = subject
                  .replace(/^(Re|RE|Fwd|FWD|Fw|FW|回复|转发|答复):\s*/gi, '')
                  .replace(/^\[.*?\]\s*/, '') // Remove [tags]
                  .trim()
                  .toLowerCase();

                allEmails.push({
                  uid: message.uid,
                  subject,
                  normalizedSubject,
                  sender: fromAddr?.address || fromAddr?.name || '',
                  recipient: toAddr?.address || toAddr?.name || '',
                  date: envelope.date ? envelope.date.toISOString() : new Date().toISOString()
                });
              }
            }
          } catch (batchError) {
            console.error(`[Conversations] Error fetching batch ${i}-${i + batchSize}:`, batchError);
            // Continue with next batch
          }

          // Update activity timestamp to prevent connection timeout
          session.lastActivity = Date.now();
        }

        console.log(`[Conversations] Fetched ${allEmails.length} emails`);

        // Group emails by normalized subject
        const conversationMap = new Map<string, typeof allEmails>();

        for (const email of allEmails) {
          const key = email.normalizedSubject || `__no_subject_${email.uid}`;
          if (!conversationMap.has(key)) {
            conversationMap.set(key, []);
          }
          conversationMap.get(key)!.push(email);
        }

        // Convert to array and sort each conversation by date
        const conversations = Array.from(conversationMap.entries()).map(([key, emails]) => {
          // Sort emails within conversation by date (oldest first for reading order)
          emails.sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());

          const latestEmail = emails[emails.length - 1];
          const firstEmail = emails[0];

          return {
            id: key,
            subject: firstEmail?.subject || '(无主题)', // Use first email's subject as conversation title
            emailCount: emails.length,
            latestDate: latestEmail?.date || new Date().toISOString(),
            firstEmail: firstEmail ? {
              uid: firstEmail.uid,
              subject: firstEmail.subject,
              sender: firstEmail.sender,
              recipient: firstEmail.recipient,
              date: firstEmail.date
            } : null,
            latestEmail: latestEmail ? {
              uid: latestEmail.uid,
              subject: latestEmail.subject,
              sender: latestEmail.sender,
              recipient: latestEmail.recipient,
              date: latestEmail.date
            } : null,
            participants: [...new Set(emails.map(e => e.sender).filter(Boolean))],
            emails: emails.map(e => ({
              uid: e.uid,
              subject: e.subject || '(无主题)',
              sender: e.sender || '(未知)',
              recipient: e.recipient || '',
              date: e.date
            }))
          };
        }).filter(conv => conv.emails && conv.emails.length > 0); // Filter out empty conversations

        // Sort conversations by latest email date
        conversations.sort((a, b) => {
          const dateA = new Date(a.latestDate).getTime();
          const dateB = new Date(b.latestDate).getTime();
          return sortOrder === 'asc' ? dateA - dateB : dateB - dateA;
        });

        // Paginate conversations
        const totalConversations = conversations.length;
        const totalPages = Math.ceil(totalConversations / pageSize);
        const validPage = Math.max(1, Math.min(page, totalPages));
        const startIndex = (validPage - 1) * pageSize;
        const endIndex = Math.min(startIndex + pageSize, totalConversations);
        const pageConversations = conversations.slice(startIndex, endIndex);

        console.log(`[Conversations] Found ${totalConversations} conversations, returning page ${validPage}/${totalPages}`);

        res.json({
          success: true,
          conversations: pageConversations,
          pagination: {
            page: validPage,
            pageSize,
            totalCount: totalConversations,
            totalPages
          }
        });
      } finally {
        await connection.mailboxClose();
      }
    } catch (error) {
      console.error('[Conversations] Error:', error);
      res.status(500).json({ error: error instanceof Error ? error.message : 'Unknown error' });
    }
  });
});

/**
 * POST /api/emails/batch-delete - Delete multiple emails by UID
 * Moves emails to Trash folder with streaming progress
 * Requirements: 6.5
 */
app.post('/api/emails/batch-delete', async (req, res) => {
  const { sessionId, folder = 'INBOX', uids } = req.body;

  if (!uids || !Array.isArray(uids) || uids.length === 0) {
    return res.status(400).json({ error: 'UIDs array is required' });
  }

  await runWithSession(req, res, sessionId, async (session, isAborted) => {
    // Use streaming response for large deletions
    const totalCount = uids.length;
    const useStreaming = totalCount > 100;

    try {
      console.log(`[BatchDelete] Deleting ${totalCount} emails from ${folder}, streaming: ${useStreaming}`);

      const connection = session.connection;

      // Get trash folder for this provider
      const deleter = new EmailDeleter();
      const trashFolder = await deleter.getTrashFolderName(connection);
      console.log(`[BatchDelete] Provider: ${session.provider}, Trash folder: ${trashFolder}`);

      if (!trashFolder) {
        return res.status(500).json({ error: 'Could not find Trash folder' });
      }

      // Open the mailbox in write mode
      await connection.mailboxOpen(folder, { readOnly: false });

      let deleted = 0;
      let errors = 0;

      if (useStreaming) {
        // Streaming mode for large deletions
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Transfer-Encoding', 'chunked');
        res.write(JSON.stringify({ type: 'init', total: totalCount }) + '\n');
      }

      try {
        // Process in batches of 50 to avoid timeout
        const batchSize = 50;
        for (let i = 0; i < uids.length; i += batchSize) {
          if (isAborted()) {
            console.log('[BatchDelete] Client disconnected, stopping');
            break;
          }

          const batch = uids.slice(i, i + batchSize);
          const range = batch.join(',');

          try {
            // Always use messageMove to Trash (safer than messageDelete)
            await connection.messageMove(range, trashFolder, { uid: true });
            console.log(`[BatchDelete] Moved ${batch.length} emails to ${trashFolder}`);
            deleted += batch.length;

            if (useStreaming && !isAborted()) {
              res.write(JSON.stringify({
                type: 'progress',
                deleted,
                total: totalCount,
                percent: Math.round((deleted / totalCount) * 100)
              }) + '\n');
            }
          } catch (error) {
            console.error(`[BatchDelete] Error deleting batch: ${error instanceof Error ? error.message : 'Unknown'}`);
            errors += batch.length;

            if (useStreaming && !isAborted()) {
              res.write(JSON.stringify({
                type: 'progress',
                deleted,
                errors,
                total: totalCount,
                error: error instanceof Error ? error.message : 'Unknown'
              }) + '\n');
            }
          }

          // Small delay between batches to prevent overwhelming the server
          if (i + batchSize < uids.length) {
            await new Promise(resolve => setTimeout(resolve, 100));
          }
        }
      } finally {
        await connection.mailboxClose();
      }

      console.log(`[BatchDelete] Deleted ${deleted} emails, ${errors} errors`);

      if (isAborted()) {
        return;
      }

      const result = {
        success: true,
        deleted,
        errors,
        message: `成功删除 ${deleted} 封邮件${errors > 0 ? `，${errors} 封失败` : ''}`
      };

      if (useStreaming) {
        res.write(JSON.stringify({ type: 'complete', ...result }) + '\n');
        res.end();
      } else {
        res.json(result);
      }
    } catch (error) {
      console.error('[BatchDelete] Error:', error);
      if (!isAborted()) {
        sendStreamError(res, error);
      }
    }
  });
});

// ============================================
// Folder Management API Endpoints
// ============================================

/**
 * POST /api/folders - Get list of all folders
 */
app.post('/api/folders', async (req, res) => {
  const { sessionId } = req.body;
  await runWithSession(req, res, sessionId, async (session, isAborted) => {
    try {
      const connection = session.connection;
      const rawFolders = await connection.list();

      // Process folders with display names
      const folders = rawFolders.map((f: { path: string; name: string }) => {
        let displayName = f.path;

        // Add Chinese display names for common folders
        const lowerPath = f.path.toLowerCase();
        if (lowerPath === 'inbox') displayName = 'INBOX (收件箱)';
        else if (lowerPath === 'sent' || lowerPath === 'sent messages' || f.path === '[Gmail]/Sent Mail') displayName = f.path + ' (已发送)';
        else if (lowerPath === 'drafts' || f.path === '[Gmail]/Drafts') displayName = f.path + ' (草稿)';
        else if (lowerPath === 'trash' || lowerPath === 'deleted' || f.path === '[Gmail]/Trash') displayName = f.path + ' (回收站)';
        else if (lowerPath === 'spam' || lowerPath === 'junk' || lowerPath === 'bulk' || f.path === '[Gmail]/Spam') displayName = f.path + ' (垃圾邮件)';
        else if (lowerPath === 'archive' || f.path === '[Gmail]/All Mail') displayName = f.path + ' (归档)';

        return {
          name: f.path,
          displayName
        };
      }).filter((f: { name: string }) => f.name !== '[Gmail]'); // Filter out virtual [Gmail] folder

      res.json({ folders });
    } catch (error) {
      console.error('[FolderList] Error:', error);
      res.status(500).json({ error: error instanceof Error ? error.message : 'Unknown error' });
    }
  });
});

/**
 * POST /api/folders/create - Create a new folder
 */
app.post('/api/folders/create', async (req, res) => {
  const { sessionId, folderName } = req.body;

  if (!folderName || typeof folderName !== 'string' || folderName.trim() === '') {
    return res.status(400).json({ error: 'Folder name is required' });
  }

  await runWithSession(req, res, sessionId, async (session, isAborted) => {
    try {
      const connection = session.connection;
      const cleanName = folderName.trim();

      console.log(`[FolderCreate] Creating folder: ${cleanName}`);

      await connection.mailboxCreate(cleanName);

      // Refresh folder list
      const folders = await connection.list();
      const folderPaths = folders.map((f: { path: string }) => f.path);

      console.log(`[FolderCreate] Folder created successfully`);

      res.json({
        success: true,
        message: `文件夹 "${cleanName}" 创建成功`,
        folders: folderPaths
      });
    } catch (error) {
      console.error('[FolderCreate] Error:', error);
      const message = error instanceof Error ? error.message : 'Unknown error';
      if (message.includes('ALREADYEXISTS') || message.includes('already exists')) {
        res.status(400).json({ error: '文件夹已存在' });
      } else {
        res.status(500).json({ error: message });
      }
    }
  });
});

/**
 * POST /api/folders/delete - Delete a folder
 */
app.post('/api/folders/delete', async (req, res) => {
  const { sessionId, folderName } = req.body;

  if (!folderName || typeof folderName !== 'string') {
    return res.status(400).json({ error: 'Folder name is required' });
  }

  // Prevent deletion of system folders
  const protectedFolders = ['INBOX', 'Sent', 'Drafts', 'Trash', 'Spam', 'Junk', 'Bulk',
    '[Gmail]', '[Gmail]/All Mail', '[Gmail]/Drafts', '[Gmail]/Sent Mail', '[Gmail]/Spam', '[Gmail]/Starred', '[Gmail]/Trash'];

  if (protectedFolders.some(f => folderName.toLowerCase() === f.toLowerCase())) {
    return res.status(400).json({ error: '无法删除系统文件夹' });
  }

  await runWithSession(req, res, sessionId, async (session, isAborted) => {

    try {
      const connection = session.connection;

      console.log(`[FolderDelete] Deleting folder: ${folderName}`);

      await connection.mailboxDelete(folderName);

      // Refresh folder list
      const folders = await connection.list();
      const folderPaths = folders.map((f: { path: string }) => f.path);

      console.log(`[FolderDelete] Folder deleted successfully`);

      res.json({
        success: true,
        message: `文件夹 "${folderName}" 删除成功`,
        folders: folderPaths
      });
    } catch (error) {
      console.error('[FolderDelete] Error:', error);
      const message = error instanceof Error ? error.message : 'Unknown error';
      if (message.includes('NONEXISTENT') || message.includes('not exist')) {
        res.status(400).json({ error: '文件夹不存在' });
      } else {
        res.status(500).json({ error: message });
      }
    }
  });
});

/**
 * POST /api/folders/rename - Rename a folder
 */
app.post('/api/folders/rename', async (req, res) => {
  const { sessionId, oldName, newName } = req.body;

  if (!oldName || !newName || typeof oldName !== 'string' || typeof newName !== 'string') {
    return res.status(400).json({ error: 'Old and new folder names are required' });
  }

  // Prevent renaming of system folders
  const protectedFolders = ['INBOX', 'Sent', 'Drafts', 'Trash', 'Spam', 'Junk', 'Bulk',
    '[Gmail]', '[Gmail]/All Mail', '[Gmail]/Drafts', '[Gmail]/Sent Mail', '[Gmail]/Spam', '[Gmail]/Starred', '[Gmail]/Trash'];

  if (protectedFolders.some(f => oldName.toLowerCase() === f.toLowerCase())) {
    return res.status(400).json({ error: '无法重命名系统文件夹' });
  }

  await runWithSession(req, res, sessionId, async (session, isAborted) => {

    try {
      const connection = session.connection;
      const cleanNewName = newName.trim();

      console.log(`[FolderRename] Renaming folder: ${oldName} -> ${cleanNewName}`);

      await connection.mailboxRename(oldName, cleanNewName);

      // Refresh folder list
      const folders = await connection.list();
      const folderPaths = folders.map((f: { path: string }) => f.path);

      console.log(`[FolderRename] Folder renamed successfully`);

      res.json({
        success: true,
        message: `文件夹已重命名为 "${cleanNewName}"`,
        folders: folderPaths
      });
    } catch (error) {
      console.error('[FolderRename] Error:', error);
      const message = error instanceof Error ? error.message : 'Unknown error';
      res.status(500).json({ error: message });
    }
  });
});

/**
 * POST /api/emails/move - Move emails to a different folder with streaming progress
 */
app.post('/api/emails/move', async (req, res) => {
  const { sessionId, sourceFolder = 'INBOX', targetFolder, uids } = req.body;

  if (!targetFolder || typeof targetFolder !== 'string') {
    return res.status(400).json({ error: 'Target folder is required' });
  }

  if (!uids || !Array.isArray(uids) || uids.length === 0) {
    return res.status(400).json({ error: 'UIDs array is required' });
  }

  await runWithSession(req, res, sessionId, async (session, isAborted) => {
    const totalCount = uids.length;
    const useStreaming = totalCount > 100;

    try {
      console.log(`[EmailMove] Moving ${totalCount} emails from ${sourceFolder} to ${targetFolder}`);

      // For large moves, use streaming response
      if (useStreaming) {
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Transfer-Encoding', 'chunked');

        // Send init message
        const initMsg = { type: 'init', total: totalCount };
        res.write(JSON.stringify(initMsg) + '\n');
      }

      const connection = session.connection;

      // Open source mailbox in write mode
      await connection.mailboxOpen(sourceFolder, { readOnly: false });

      let moved = 0;
      let errors = 0;

      try {
        // Process in batches of 50 to avoid timeout
        const batchSize = 50;
        for (let i = 0; i < uids.length; i += batchSize) {
          if (isAborted()) {
            console.log('[EmailMove] Client disconnected, stopping');
            break;
          }

          const batch = uids.slice(i, i + batchSize);
          const range = batch.join(',');

          try {
            await connection.messageMove(range, targetFolder, { uid: true });
            moved += batch.length;
            console.log(`[EmailMove] Moved batch of ${batch.length} emails`);

            // Send progress update for streaming
            if (useStreaming && !isAborted()) {
              const percent = Math.round((moved / totalCount) * 100);
              const progress = { type: 'progress', moved, total: totalCount, percent };
              res.write(JSON.stringify(progress) + '\n');
            }
          } catch (error) {
            console.error(`[EmailMove] Error moving batch: ${error instanceof Error ? error.message : 'Unknown'}`);
            errors += batch.length;
          }
        }
      } finally {
        await connection.mailboxClose();
      }

      console.log(`[EmailMove] Moved ${moved} emails, ${errors} errors`);

      if (isAborted()) {
        return;
      }

      if (useStreaming) {
        const finalResult = {
          type: 'complete',
          success: true,
          moved,
          errors,
          message: `成功移动 ${moved} 封邮件${errors > 0 ? `，${errors} 封失败` : ''}`
        };
        res.write(JSON.stringify(finalResult) + '\n');
        res.end();
      } else {
        res.json({
          success: true,
          moved,
          errors,
          message: `成功移动 ${moved} 封邮件${errors > 0 ? `，${errors} 封失败` : ''}`
        });
      }
    } catch (error) {
      console.error('[EmailMove] Error:', error);
      if (!isAborted()) {
        sendStreamError(res, error);
      }
    }
  });
});

/**
 * POST /api/emails/content - Get email content by UID
 * Returns the full email body content
 */
app.post('/api/emails/content', async (req, res) => {
  const { sessionId, folder = 'INBOX', uid } = req.body;

  if (!uid) {
    return res.status(400).json({ error: 'Email UID is required' });
  }

  await runWithSession(req, res, sessionId, async (session, isAborted) => {
    try {
      console.log(`[EmailContent] Fetching email ${uid} from ${folder}`);

      const connection = session.connection;

      // Open the mailbox in read-only mode
      await connection.mailboxOpen(folder, { readOnly: true });

      try {
        // Fetch the email with full body
        let emailContent = null;

        for await (const message of connection.fetch(String(uid), {
          uid: true,
          envelope: true,
          source: true
        }, { uid: true })) {
          if (message.source) {
            const rawSource = message.source;

            // Parse the email to extract body
            const parser = new EmailParser();
            const parsed = await parser.parse(rawSource, message.uid);
            const searchableContent = await resolveBrowserViewSearchableText(
              parsed.textContent,
              parsed.htmlContent,
              parser,
              true
            );

            // Prefer HTML content if available, otherwise use text
            const bodyContent = parsed.htmlContent || searchableContent || '';
            const isHtml = !!parsed.htmlContent;

            // For raw content, use the normalized searchable text so users can inspect
            // values that only exist in HTML or href attributes.
            const rawContent = searchableContent || (isHtml ? parser.stripHtml(bodyContent) : bodyContent);

            emailContent = {
              uid: message.uid,
              subject: message.envelope?.subject || parsed.subject || '',
              from: message.envelope?.from?.[0]?.address || parsed.from || '',
              to: message.envelope?.to?.[0]?.address || '',
              date: message.envelope?.date?.toISOString() || parsed.date?.toISOString() || '',
              content: bodyContent,
              rawContent: rawContent,
              isHtml
            };
          }
        }

        if (!emailContent) {
          return res.status(404).json({ error: 'Email not found' });
        }

        console.log(`[EmailContent] Returning email content, isHtml: ${emailContent.isHtml}`);

        res.json({
          success: true,
          ...emailContent
        });
      } finally {
        await connection.mailboxClose();
      }
    } catch (error) {
      console.error('[EmailContent] Error:', error);
      res.status(500).json({ error: error instanceof Error ? error.message : 'Unknown error' });
    }
  });
});

// ============================================
// User Data Export/Import API Endpoints
// ============================================

// GET /api/user/export - Export all user data (mailboxes + patterns)
app.get('/api/user/export', authMiddleware, async (req: Request, res: Response) => {
  const userId = req.user!.id;

  try {
    const mailboxes = await getMailboxes(userId);
    const patterns = await getPatterns(userId);

    // Decrypt passwords for export
    const exportMailboxes = mailboxes.map(m => ({
      email: m.email,
      password: decryptPassword(m.encryptedPassword),
      provider: m.provider || 'yahoo',
      addedAt: m.addedAt,
      lastUsed: m.lastUsed,
    }));

    const exportData = {
      version: '1.0',
      exportedAt: new Date().toISOString(),
      mailboxes: exportMailboxes,
      patterns: patterns.map(p => ({
        patternName: p.patternName,
        subjectPattern: p.subjectPattern,
        regexPattern: p.regexPattern,
        regexFlags: p.regexFlags,
        tags: p.tags,
        createdAt: p.createdAt,
        lastUsed: p.lastUsed,
      })),
    };

    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename=user-data-${new Date().toISOString().slice(0,10)}.json`);
    res.json(exportData);
  } catch (error) {
    console.error('[Export] Error:', error);
    res.status(500).json({ error: 'Failed to export user data' });
  }
});

// POST /api/user/import - Import user data (mailboxes + patterns)
app.post('/api/user/import', authMiddleware, async (req: Request, res: Response) => {
  const userId = req.user!.id;
  const { data, options } = req.body;

  if (!data) {
    return res.status(400).json({ error: 'No data provided' });
  }

  const mergeMode = options?.merge ?? true; // Default: merge with existing
  const importMailboxes = options?.importMailboxes ?? true;
  const importPatterns = options?.importPatterns ?? true;

  try {
    let mailboxesImported = 0;
    let patternsImported = 0;
    let mailboxesSkipped = 0;
    let patternsSkipped = 0;

    // Import mailboxes
    if (importMailboxes && data.mailboxes && Array.isArray(data.mailboxes)) {
      const existingMailboxes = await getMailboxes(userId);
      const existingEmails = new Set(existingMailboxes.map(m => m.email.toLowerCase()));

      for (const mailbox of data.mailboxes) {
        if (!mailbox.email || !mailbox.password) continue;

        // Skip if already exists (in merge mode)
        if (mergeMode && existingEmails.has(mailbox.email.toLowerCase())) {
          mailboxesSkipped++;
          continue;
        }

        try {
          await saveMailbox(userId, {
            email: mailbox.email,
            password: mailbox.password,
            provider: mailbox.provider || 'yahoo',
          });
          mailboxesImported++;
        } catch (e) {
          console.warn(`[Import] Failed to import mailbox ${mailbox.email}:`, e);
          mailboxesSkipped++;
        }
      }
    }

    // Import patterns
    if (importPatterns && data.patterns && Array.isArray(data.patterns)) {
      const existingPatterns = await getPatterns(userId);
      const existingRegex = new Set(existingPatterns.map(p => `${p.subjectPattern}|${p.regexPattern}`));

      for (const pattern of data.patterns) {
        if (!pattern.regexPattern) continue;

        const key = `${pattern.subjectPattern || ''}|${pattern.regexPattern}`;

        // Skip if already exists (in merge mode)
        if (mergeMode && existingRegex.has(key)) {
          patternsSkipped++;
          continue;
        }

        try {
          await savePattern(userId, {
            patternName: pattern.patternName,
            subjectPattern: pattern.subjectPattern || '',
            regexPattern: pattern.regexPattern,
            regexFlags: pattern.regexFlags || 'g',
            tags: pattern.tags || [],
          });
          patternsImported++;
        } catch (e) {
          console.warn(`[Import] Failed to import pattern:`, e);
          patternsSkipped++;
        }
      }
    }

    res.json({
      success: true,
      imported: {
        mailboxes: mailboxesImported,
        patterns: patternsImported,
      },
      skipped: {
        mailboxes: mailboxesSkipped,
        patterns: patternsSkipped,
      },
    });
  } catch (error) {
    console.error('[Import] Error:', error);
    res.status(500).json({ error: 'Failed to import user data' });
  }
});

// DELETE /api/user/data - Clear all user data
app.delete('/api/user/data', authMiddleware, async (req: Request, res: Response) => {
  const userId = req.user!.id;
  const { clearMailboxes, clearPatterns } = req.body;

  try {
    let mailboxesCleared = 0;
    let patternsCleared = 0;

    if (clearMailboxes) {
      const mailboxes = await getMailboxes(userId);
      for (const mailbox of mailboxes) {
        await deleteMailbox(userId, mailbox.id);
        mailboxesCleared++;
      }
    }

    if (clearPatterns) {
      const patterns = await getPatterns(userId);
      for (const pattern of patterns) {
        await deletePattern(userId, pattern.id);
        patternsCleared++;
      }
    }

    res.json({
      success: true,
      cleared: {
        mailboxes: mailboxesCleared,
        patterns: patternsCleared,
      },
    });
  } catch (error) {
    console.error('[ClearData] Error:', error);
    res.status(500).json({ error: 'Failed to clear user data' });
  }
});

const PORT = process.env.PORT || 3000;

let httpServer: ReturnType<typeof app.listen> | null = null;
let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;

  console.log(`[Server] Received ${signal}, shutting down...`);
  clearInterval(healthCheckTimer);

  const forceExit = setTimeout(() => {
    console.error('[Server] Graceful shutdown timed out, forcing exit');
    process.exit(1);
  }, 5000);
  forceExit.unref();

  // 1. Stop accepting new HTTP connections and close idle keep-alives first.
  if (httpServer) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 2000);
      timer.unref();
      httpServer!.close(() => {
        clearTimeout(timer);
        console.log('[Server] HTTP server closed');
        resolve();
      });
      httpServer!.closeIdleConnections?.();
    });
  }

  // 2. Log out every active IMAP session so the provider does not keep
  // half-open connections around. This also unblocks in-flight requests.
  await Promise.allSettled(
    [...connections.values()].map((session) => session.connector.disconnect())
  );
  connections.clear();

  // 3. Drop any remaining sockets, then exit cleanly.
  httpServer?.closeAllConnections?.();
  clearTimeout(forceExit);
  process.exit(0);
}

process.on('SIGTERM', () => {
  void shutdown('SIGTERM');
});
process.on('SIGINT', () => {
  void shutdown('SIGINT');
});

// Initialize default user and start server
(async () => {
  try {
    // Ensure default admin user exists
    await ensureDefaultUser();

    httpServer = app.listen(PORT, () => {
      console.log(`Yahoo Mail Extractor Web UI running at http://localhost:${PORT}`);
    });
  } catch (error) {
    console.error('Failed to start server:', error);
    process.exit(1);
  }
})();
