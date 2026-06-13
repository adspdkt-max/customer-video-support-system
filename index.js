/**
 * AtomQuest Hackathon 1.0 — Real-Time Video Support Platform
 * Server: Express + Socket.IO WebRTC Signaling + Session Management
 */

const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const { v4: uuidv4 } = require('uuid');
const path = require('path');
const cors = require('cors');
const multer = require('multer');
const fs = require('fs');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] },
  maxHttpBufferSize: 10 * 1024 * 1024, // 10MB for file sharing
});

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, './')));

// ─── Ensure uploads directory ────────────────────────────────────────────────
const uploadsDir = path.join(__dirname, '../public/uploads');
if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });

const storage = multer.diskStorage({
  destination: uploadsDir,
  filename: (req, file, cb) => cb(null, `${Date.now()}-${file.originalname}`),
});
const upload = multer({ storage, limits: { fileSize: 10 * 1024 * 1024 } });

// ─── In-Memory Store ──────────────────────────────────────────────────────────
const sessions = new Map();   // sessionId → session object
const agents   = new Map();   // socketId → agent info
const metrics  = {
  totalSessions: 0,
  totalMessages: 0,
  activeSessions: 0,
  errors: 0,
};

// ─── Hardcoded Agent Credentials (demo) ──────────────────────────────────────
const AGENT_CREDENTIALS = {
  'agent@atomberg.com': { password: 'agent123', name: 'Support Agent', id: 'agent-001' },
  'admin@atomberg.com': { password: 'admin123', name: 'Admin User',    id: 'agent-002' },
};

// ─── Helper: Create Session Object ───────────────────────────────────────────
function createSession(agentId, agentName) {
  const id = uuidv4();
  const session = {
    id,
    token: uuidv4(),
    agentId,
    agentName,
    participants: [],
    messages:    [],
    files:       [],
    status:      'waiting',   // waiting | active | ended
    recording:   false,
    recordingStatus: 'idle', // idle | recording | processing | ready
    recordingUrl: null,
    startTime:   null,
    endTime:     null,
    createdAt:   Date.now(),
    events:      [{ type: 'created', time: Date.now(), actor: agentName }],
  };
  sessions.set(id, session);
  metrics.totalSessions++;
  metrics.activeSessions++;
  return session;
}

// ─── REST API ─────────────────────────────────────────────────────────────────

// Agent login
app.post('/api/agent/login', (req, res) => {
  const { email, password } = req.body;
  const agent = AGENT_CREDENTIALS[email];
  if (!agent || agent.password !== password) {
    metrics.errors++;
    return res.status(401).json({ error: 'Invalid credentials' });
  }
  res.json({ success: true, agent: { id: agent.id, name: agent.name, email } });
});

// Create session (agent only)
app.post('/api/sessions', (req, res) => {
  const { agentId, agentName } = req.body;
  if (!agentId) return res.status(400).json({ error: 'Agent ID required' });
  const session = createSession(agentId, agentName || 'Agent');
  const inviteLink = `${req.protocol}://${req.get('host')}/join?token=${session.token}&session=${session.id}`;
  res.json({ session: { ...session, inviteLink } });
});

// Get session by ID
app.get('/api/sessions/:id', (req, res) => {
  const session = sessions.get(req.params.id);
  if (!session) return res.status(404).json({ error: 'Session not found' });
  res.json({ session });
});

// Validate invite token
app.get('/api/sessions/join/:token', (req, res) => {
  const session = [...sessions.values()].find(s => s.token === req.params.token);
  if (!session) return res.status(404).json({ error: 'Invalid or expired invite' });
  if (session.status === 'ended') return res.status(410).json({ error: 'Session has ended' });
  res.json({ session: { id: session.id, agentName: session.agentName, status: session.status } });
});

// Get all sessions (admin dashboard)
app.get('/api/admin/sessions', (req, res) => {
  const all = [...sessions.values()].map(s => ({
    id:           s.id,
    agentName:    s.agentName,
    status:       s.status,
    participants: s.participants.length,
    messages:     s.messages.length,
    createdAt:    s.createdAt,
    startTime:    s.startTime,
    endTime:      s.endTime,
    duration:     s.startTime ? (s.endTime || Date.now()) - s.startTime : 0,
  }));
  res.json({ sessions: all, metrics });
});

// Get session chat history
app.get('/api/sessions/:id/messages', (req, res) => {
  const session = sessions.get(req.params.id);
  if (!session) return res.status(404).json({ error: 'Not found' });
  res.json({ messages: session.messages });
});

// File upload
app.post('/api/sessions/:id/upload', upload.single('file'), (req, res) => {
  const session = sessions.get(req.params.id);
  if (!session) return res.status(404).json({ error: 'Session not found' });
  const fileInfo = {
    id:           uuidv4(),
    name:         req.file.originalname,
    url:          `/uploads/${req.file.filename}`,
    size:         req.file.size,
    mimetype:     req.file.mimetype,
    uploadedBy:   req.body.sender || 'Unknown',
    uploadedAt:   Date.now(),
  };
  session.files.push(fileInfo);
  res.json({ file: fileInfo });
});

// Metrics endpoint
app.get('/api/metrics', (req, res) => {
  res.json({
    ...metrics,
    activeSessions: [...sessions.values()].filter(s => s.status === 'active').length,
    waitingSessions: [...sessions.values()].filter(s => s.status === 'waiting').length,
    endedSessions: [...sessions.values()].filter(s => s.status === 'ended').length,
    connectedAgents: agents.size,
    uptime: process.uptime(),
    timestamp: Date.now(),
  });
});

// ─── Page Routes ──────────────────────────────────────────────────────────────
app.get('/', (req, res) =>
  res.sendFile(path.join(__dirname, 'index.html'))
);

app.get('/agent', (req, res) =>
  res.sendFile(path.join(__dirname, 'Agent.html'))
);

app.get('/join', (req, res) =>
  res.sendFile(path.join(__dirname, 'join.html'))
);

// ─── Socket.IO — Signaling & Real-time ───────────────────────────────────────
io.on('connection', (socket) => {
  console.log(`[+] Socket connected: ${socket.id}`);

  // ── Join Session ──────────────────────────────────────────────────────────
  socket.on('join-session', ({ sessionId, userId, userName, role }) => {
    const session = sessions.get(sessionId);
    if (!session) {
      socket.emit('error', { code: 'SESSION_NOT_FOUND', message: 'Session does not exist' });
      return;
    }
    if (session.status === 'ended') {
      socket.emit('error', { code: 'SESSION_ENDED', message: 'This session has already ended' });
      return;
    }

    // Role enforcement: only agents can rejoin a waiting session as agent
    if (role === 'customer' && session.participants.find(p => p.role === 'customer' && p.connected)) {
      // Allow reconnect but note duplicate
      console.log(`[!] Duplicate customer join attempt: ${userName}`);
    }

    socket.join(sessionId);
    socket.sessionId = sessionId;
    socket.userId    = userId;
    socket.userName  = userName;
    socket.role      = role;

    // Track participant
    const existing = session.participants.find(p => p.userId === userId);
    if (existing) {
      existing.socketId  = socket.id;
      existing.connected = true;
      existing.reconnectedAt = Date.now();
      session.events.push({ type: 'reconnect', time: Date.now(), actor: userName });
      socket.to(sessionId).emit('participant-reconnected', { userId, userName, role });
    } else {
      session.participants.push({ userId, userName, role, socketId: socket.id, joinedAt: Date.now(), connected: true });
      session.events.push({ type: 'join', time: Date.now(), actor: userName, role });
    }

    if (role === 'agent') agents.set(socket.id, { socketId: socket.id, userId, userName, sessionId });

    // Update session status
    const hasAgent    = session.participants.some(p => p.role === 'agent' && p.connected);
    const hasCustomer = session.participants.some(p => p.role === 'customer' && p.connected);
    if (hasAgent && hasCustomer && session.status === 'waiting') {
      session.status    = 'active';
      session.startTime = Date.now();
      io.to(sessionId).emit('session-status', { status: 'active', startTime: session.startTime });
    }

    // Send session state to joiner
    socket.emit('session-joined', {
      session: {
        id:           session.id,
        status:       session.status,
        participants: session.participants,
        messages:     session.messages,
        files:        session.files,
        recording:    session.recording,
        recordingStatus: session.recordingStatus,
        startTime:    session.startTime,
      },
      selfId: socket.id,
    });

    // Notify others
    socket.to(sessionId).emit('participant-joined', { userId, userName, role, socketId: socket.id });
    console.log(`[→] ${userName} (${role}) joined session ${sessionId}`);
  });

  // ── WebRTC Signaling ──────────────────────────────────────────────────────
  socket.on('webrtc-offer', ({ targetSocketId, offer, sessionId }) => {
    io.to(targetSocketId).emit('webrtc-offer', { offer, fromSocketId: socket.id, fromName: socket.userName });
  });

  socket.on('webrtc-answer', ({ targetSocketId, answer }) => {
    io.to(targetSocketId).emit('webrtc-answer', { answer, fromSocketId: socket.id });
  });

  socket.on('webrtc-ice-candidate', ({ targetSocketId, candidate }) => {
    io.to(targetSocketId).emit('webrtc-ice-candidate', { candidate, fromSocketId: socket.id });
  });

  // ── Media Controls ────────────────────────────────────────────────────────
  socket.on('media-state', ({ sessionId, audio, video }) => {
    socket.to(sessionId).emit('remote-media-state', {
      userId:   socket.userId,
      userName: socket.userName,
      audio,
      video,
    });
  });

  // ── Chat Messages ─────────────────────────────────────────────────────────
  socket.on('chat-message', ({ sessionId, message, type = 'text' }) => {
    const session = sessions.get(sessionId);
    if (!session) return;

    const msg = {
      id:        uuidv4(),
      sender:    socket.userName,
      role:      socket.role,
      content:   message,
      type,
      timestamp: Date.now(),
    };
    session.messages.push(msg);
    metrics.totalMessages++;
    io.to(sessionId).emit('chat-message', msg);
  });

  // ── File Share Notification ───────────────────────────────────────────────
  socket.on('file-shared', ({ sessionId, file }) => {
    const session = sessions.get(sessionId);
    if (!session) return;
    const msg = {
      id:        uuidv4(),
      sender:    socket.userName,
      role:      socket.role,
      content:   file.name,
      fileUrl:   file.url,
      fileSize:  file.size,
      mimetype:  file.mimetype,
      type:      'file',
      timestamp: Date.now(),
    };
    session.messages.push(msg);
    io.to(sessionId).emit('chat-message', msg);
  });

  // ── Recording Controls (agent only) ──────────────────────────────────────
  socket.on('start-recording', ({ sessionId }) => {
    if (socket.role !== 'agent') return;
    const session = sessions.get(sessionId);
    if (!session) return;
    session.recording = true;
    session.recordingStatus = 'recording';
    session.events.push({ type: 'recording-start', time: Date.now(), actor: socket.userName });
    io.to(sessionId).emit('recording-status', { recording: true, status: 'recording' });
  });

  socket.on('stop-recording', ({ sessionId }) => {
    if (socket.role !== 'agent') return;
    const session = sessions.get(sessionId);
    if (!session) return;
    session.recording = false;
    session.recordingStatus = 'processing';
    session.events.push({ type: 'recording-stop', time: Date.now(), actor: socket.userName });
    io.to(sessionId).emit('recording-status', { recording: false, status: 'processing' });

    // Simulate processing → ready
    setTimeout(() => {
      if (session) {
        session.recordingStatus = 'ready';
        session.recordingUrl = `/uploads/recording-${sessionId}-${Date.now()}.webm`;
        io.to(sessionId).emit('recording-status', {
          recording: false,
          status:    'ready',
          url:       session.recordingUrl,
        });
      }
    }, 3000);
  });

  // ── End Session (agent only) ──────────────────────────────────────────────
  socket.on('end-session', ({ sessionId }) => {
    if (socket.role !== 'agent') return;
    const session = sessions.get(sessionId);
    if (!session) return;
    session.status  = 'ended';
    session.endTime = Date.now();
    session.events.push({ type: 'ended', time: Date.now(), actor: socket.userName });
    metrics.activeSessions = Math.max(0, metrics.activeSessions - 1);
    io.to(sessionId).emit('session-ended', {
      endedBy:  socket.userName,
      endTime:  session.endTime,
      duration: session.endTime - (session.startTime || session.createdAt),
    });
    console.log(`[✓] Session ${sessionId} ended by ${socket.userName}`);
  });

  // ── Admin: Force-end session ──────────────────────────────────────────────
  socket.on('admin-end-session', ({ sessionId }) => {
    const session = sessions.get(sessionId);
    if (!session) return;
    session.status  = 'ended';
    session.endTime = Date.now();
    io.to(sessionId).emit('session-ended', { endedBy: 'Admin', endTime: session.endTime });
  });

  // ── Disconnect ────────────────────────────────────────────────────────────
  socket.on('disconnect', () => {
    agents.delete(socket.id);
    const { sessionId, userId, userName, role } = socket;
    if (!sessionId) return;

    const session = sessions.get(sessionId);
    if (!session) return;

    const participant = session.participants.find(p => p.userId === userId);
    if (participant) {
      participant.connected  = false;
      participant.disconnectedAt = Date.now();
    }

    session.events.push({ type: 'disconnect', time: Date.now(), actor: userName });
    socket.to(sessionId).emit('participant-left', { userId, userName, role });

    // Grace window: 15s for reconnect
    const gracePeriod = 15000;
    setTimeout(() => {
      const s = sessions.get(sessionId);
      if (!s || s.status === 'ended') return;
      const p = s.participants.find(p => p.userId === userId);
      if (p && !p.connected) {
        io.to(sessionId).emit('participant-disconnected', { userId, userName, role });
        // If agent left and no reconnect, end session
        if (role === 'agent') {
          s.status  = 'ended';
          s.endTime = Date.now();
          io.to(sessionId).emit('session-ended', { endedBy: 'System (agent disconnected)', endTime: s.endTime });
        }
      }
    }, gracePeriod);

    console.log(`[-] ${userName} (${role}) disconnected from session ${sessionId}`);
  });
});

// ─── Start Server ──────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`\n🚀 AtomQuest Video Support Platform`);
  console.log(`   Server running on http://localhost:${PORT}`);
  console.log(`   Agent login → http://localhost:${PORT}/agent`);
  console.log(`   Admin panel → http://localhost:${PORT}/admin\n`);
});