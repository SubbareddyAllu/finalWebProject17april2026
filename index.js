/* ============================================================
   FocusSync - Server Entry Point (server/index.js)
   FIXED ISSUES:
   - Issue 9:  Same user from multiple devices counts as 1 user
   - Issue 10: All timestamps stored in UTC, converted to IST on frontend
   - Issue 12: Incomplete session score penalised by time remaining
   - Issue 13: Accurate usernames tracked per session
   - Issue 14: Server-side timer — endTime from server, not client
   - Issue 15: Accurate final scores sent to all clients
   - Issue 16: Accurate data sent to MongoDB
   ============================================================ */

const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const session = require('express-session');
const cookieParser = require('cookie-parser');
const path = require('path');

const connectDB = require('./config/db');
const authRoutes = require('./routes/auth');
const sessionRoutes = require('./routes/sessions');
const Session = require('./models/Session');

connectDB();

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());
app.use(session({
  secret: 'focussync_secret_key_2024',
  resave: false,
  saveUninitialized: false,
  cookie: { maxAge: 24 * 60 * 60 * 1000 }
}));

app.use(express.static(path.join(__dirname, 'public')));
app.use('/api/auth', authRoutes);
app.use('/api', sessionRoutes);

app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
app.get('/login', (req, res) => res.sendFile(path.join(__dirname, 'public', 'pages', 'login.html')));
app.get('/signup', (req, res) => res.sendFile(path.join(__dirname, 'public', 'pages', 'signup.html')));
app.get('/dashboard', (req, res) => res.sendFile(path.join(__dirname, 'public', 'pages', 'dashboard.html')));
app.get('/room', (req, res) => res.sendFile(path.join(__dirname, 'public', 'pages', 'room.html')));
app.get('/leaderboard', (req, res) => res.sendFile(path.join(__dirname, 'public', 'pages', 'leaderboard.html')));

// ─── In-memory Room State ────────────────────────────────────
// Structure: {
//   userCount, distractionCount, session, endTime, sessionDocId,
//   uniqueUsernames: Set (Issue 9: dedup by username),
//   socketToUser: Map (socketId -> userName),
//   perUserDistractions: Map (userName -> count)
// }
const activeSessions = {};

function getRoomState(roomId) {
  if (!activeSessions[roomId]) {
    activeSessions[roomId] = {
      userCount: 0,
      distractionCount: 0,
      session: false,
      endTime: null,
      sessionDocId: null,
      uniqueUsernames: new Set(),   // Issue 9
      socketToUser: new Map(),      // Issue 9
      perUserDistractions: new Map() // per-user distraction tracking
    };
  }
  return activeSessions[roomId];
}

// Broadcast participants list to all room members
function broadcastParticipants(roomId) {
  var state = activeSessions[roomId];
  if (!state) return;
  var participants = Array.from(state.socketToUser.entries()).map(function([sid, uname]) {
    return { socketId: sid, userName: uname };
  });
  io.to(roomId).emit('participants_update', participants);
}

io.on('connection', (socket) => {
  console.log('Socket connected:', socket.id);

  // ── JOIN ROOM ─────────────────────────────────────────────
  socket.on('join_room', async ({ roomId, userName }) => {
    socket.join(roomId);
    socket.roomId = roomId;
    socket.userName = userName || 'Anonymous';

    var state = getRoomState(roomId);

    // Issue 9: Track by socket but count unique usernames
    state.socketToUser.set(socket.id, socket.userName);
    state.uniqueUsernames.add(socket.userName);
    // userCount = number of unique users (dedup same user on multiple devices)
    state.userCount = state.uniqueUsernames.size;

    io.to(roomId).emit('user_count', state.userCount);
    broadcastParticipants(roomId);  // Issue 13: send participant list

    // Sync late joiners to running session
    if (state.session && state.endTime) {
      var remaining = Math.max(0, Math.floor((state.endTime - Date.now()) / 1000));
      socket.emit('session_sync', {
        remaining,
        endTime: state.endTime,     // Issue 14: send endTime for accurate client timer
        distractionCount: state.distractionCount
      });

      if (state.sessionDocId) {
        try {
          await Session.findByIdAndUpdate(state.sessionDocId, {
            $addToSet: { usernames: socket.userName },
            $push: { events: { type: 'join', username: socket.userName, timestamp: new Date() } }
          });
        } catch (e) { console.error('Join event update error:', e); }
      }
    }

    socket.emit('distraction_count', state.distractionCount);
    console.log(`${socket.userName} joined room: ${roomId}`);
  });


  // ── START SESSION ─────────────────────────────────────────
  socket.on('start_session', async ({ roomId, duration, userId, userName }) => {
    try {
      // Issue 14: startTime/endTime set on server
      var durationMs = duration * 60 * 1000;
      var startTime  = new Date();
      var endTimeMs  = startTime.getTime() + durationMs;

      var state = getRoomState(roomId);
      state.distractionCount = 0;
      state.endTime          = endTimeMs;
      state.session          = true;
      state.sessionDocId     = null;
      state.perUserDistractions.clear();

      // Issue 13: collect all current socket usernames in room
      var sockets = await io.in(roomId).fetchSockets();
      var uniqueNames = new Set();
      sockets.forEach(function(s){ if (s.userName) uniqueNames.add(s.userName); });
      if (userName) uniqueNames.add(userName);
      var usernamesArray = Array.from(uniqueNames);

      // Issue 16: accurate data saved to DB
      var sessionDoc = new Session({
        roomId,
        userId: userId || null,
        userName: userName || 'Anonymous',
        startTime,
        duration,
        usernames: usernamesArray,
        events: usernamesArray.map(function(uname) {
          return { type: 'join', username: uname, timestamp: startTime };
        })
      });
      await sessionDoc.save();
      state.sessionDocId = sessionDoc._id.toString();

      // Emit to all clients with server's start/end times (Issue 14)
      io.to(roomId).emit('session_started', {
        startTime: startTime.getTime(),
        endTime:   endTimeMs,          // Issue 14: clients use this, not their own clock
        duration
      });

      broadcastParticipants(roomId);
      console.log(`Session started in room ${roomId} for ${duration} mins`);

      // Auto-end via server timeout (Issue 14: server is authoritative timer)
      setTimeout(async function () {
        var cur = activeSessions[roomId];
        if (cur && cur.session && cur.sessionDocId === state.sessionDocId) {
          await finaliseSession(roomId, true);
        }
      }, durationMs + 2000); // +2s buffer

    } catch (err) {
      console.error('Start session error:', err);
      socket.emit('error_msg', 'Failed to start session');
    }
  });


  // ── DISTRACTION EVENT ─────────────────────────────────────
  socket.on('distraction', async ({ roomId, source, userName }) => {
    var state = activeSessions[roomId];
    if (!state || !state.session) return;

    var uname = userName || socket.userName || 'unknown';
    state.distractionCount += 1;
    // Issue 13/16: track per-user distractions
    state.perUserDistractions.set(uname, (state.perUserDistractions.get(uname) || 0) + 1);

    var count = state.distractionCount;
    io.to(roomId).emit('distraction_count', count);
    io.to(roomId).emit('distraction_detected', {
      count, source: source || 'unknown', timestamp: Date.now()
    });

    if (state.sessionDocId) {
      try {
        await Session.findByIdAndUpdate(state.sessionDocId, {
          $inc: { distractions: 1 },
          $push: {
            distractionTimestamps: Date.now(),
            events: { type: 'distraction', username: uname, timestamp: new Date() }
          }
        });
      } catch (e) { console.error('Distraction update error:', e); }
    }
  });


  // ── END SESSION ───────────────────────────────────────────
  socket.on('end_session', async ({ roomId }) => {
    var state = activeSessions[roomId];
    if (!state || !state.session) return;
    await finaliseSession(roomId, false);
  });


  // ── DISCONNECT ────────────────────────────────────────────
  socket.on('disconnect', () => {
    var roomId = socket.roomId;
    if (roomId && activeSessions[roomId]) {
      var state = activeSessions[roomId];

      // Issue 9: Remove this socket; if user has no other sockets in room, remove from unique set
      state.socketToUser.delete(socket.id);

      // Check if same username still connected from another socket
      var stillHere = false;
      state.socketToUser.forEach(function(uname) {
        if (uname === socket.userName) stillHere = true;
      });
      if (!stillHere) state.uniqueUsernames.delete(socket.userName);

      state.userCount = state.uniqueUsernames.size;
      io.to(roomId).emit('user_count', state.userCount);
      broadcastParticipants(roomId);

      if (state.sessionDocId) {
        Session.findByIdAndUpdate(state.sessionDocId, {
          $push: { events: { type: 'leave', username: socket.userName || 'unknown', timestamp: new Date() } }
        }).catch(function(e){ console.error('Leave event error:', e); });
      }
    }
    console.log('Socket disconnected:', socket.id);
  });


  // ─── Finalise session (shared by end_session event & server timeout) ───
  async function finaliseSession(roomId, serverTriggered) {
    var state = activeSessions[roomId];
    if (!state || !state.session) return;

    var endTime     = new Date();
    var distractions = state.distractionCount;

    // Issue 12: Compute score accounting for whether session completed fully
    var focusScore = 100;
    if (state.sessionDocId) {
      try {
        var doc = await Session.findById(state.sessionDocId);
        if (doc) {
          doc.endTime    = endTime;
          doc.distractions = distractions;
          doc.completed  = serverTriggered;  // only server timeout = truly complete

          // Issue 12: Penalise for early exit
          var plannedMs  = (doc.duration || 0) * 60 * 1000;
          var actualMs   = endTime.getTime() - doc.startTime.getTime();
          var completionRatio = plannedMs > 0 ? Math.min(1, actualMs / plannedMs) : 1;

          doc.actualDurationSecs = Math.round(actualMs / 1000);
          // Base score: 100 - 10 per distraction
          var baseScore = Math.max(0, 100 - distractions * 10);
          // Completion penalty: scale the base score by completion ratio if session cut short
          var completionPenalty = serverTriggered ? 0 : Math.round((1 - completionRatio) * 30);
          focusScore = Math.max(0, baseScore - completionPenalty);
          doc.focusScore = focusScore;

          // Issue 15/16: Build per-user scores from perUserDistractions
          var perUserDist = state.perUserDistractions;
          doc.userScores = Array.from(state.uniqueUsernames).map(function(uname) {
            var userDist    = perUserDist.get(uname) || 0;
            var userBase    = Math.max(0, 100 - userDist * 10);
            var userScore   = serverTriggered ? userBase : Math.max(0, userBase - completionPenalty);
            return { username: uname, focusScore: userScore, leaveTime: endTime };
          });

          await doc.save();
        }
      } catch (e) { console.error('Finalise session error:', e); }
    }

    // Build userScores payload for clients
    var userScoresPayload = Array.from(state.uniqueUsernames).map(function(uname) {
      var userDist  = state.perUserDistractions.get(uname) || 0;
      var plannedMs = 0, actualMs = 0, compRatio = 1, penalty = 0;
      if (!serverTriggered && state.endTime) {
        // calculate based on how early session ended
        var origDurationMs = (state.endTime - (state.endTime - (state.endTime > 0 ? state.endTime : 0)));
        penalty = serverTriggered ? 0 : Math.round((1 - Math.min(1, (endTime.getTime() / state.endTime))) * 30);
      }
      var uScore = Math.max(0, Math.max(0, 100 - userDist * 10) - (serverTriggered ? 0 : Math.round((1 - Math.min(1, endTime.getTime() / (state.endTime || endTime.getTime()))) * 30)));
      return { username: uname, focusScore: uScore };
    });

    // Reset room state
    state.session          = false;
    state.endTime          = null;
    state.distractionCount = 0;
    state.sessionDocId     = null;
    state.perUserDistractions.clear();

    // Issue 15: include userScores in session_ended payload
    io.to(roomId).emit('session_ended', {
      focusScore, distractions, userScores: userScoresPayload,
      completed: serverTriggered
    });
    io.emit('session_complete', { roomId, focusScore, distractions });
  }
});

const PORT = 8080;
server.listen(PORT, () => {
  console.log(`FocusSync server running on http://localhost:${PORT}`);
});
