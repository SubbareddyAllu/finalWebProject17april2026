const express = require('express');
const router  = express.Router();
const Session = require('../models/Session');
const requireAuth = require('../middleware/auth');

// GET /api/sessions — all sessions (completed + incomplete) for current user
// Issue 11: includes `completed` field so frontend can classify them
router.get('/sessions', requireAuth, async (req, res) => {
  try {
    const sessions = await Session.find({ userId: req.session.userId, endTime: { $exists: true } })
      .sort({ createdAt: -1 }).limit(20);
    res.json({ sessions });
  } catch (err) { res.status(500).json({ message: 'Server error' }); }
});

// GET /api/rooms
router.get('/rooms', requireAuth, async (req, res) => {
  try {
    const rooms = await Session.distinct('roomId', { userId: req.session.userId });
    res.json({ rooms });
  } catch (err) { res.status(500).json({ message: 'Server error' }); }
});

// GET /api/stats — only completed sessions for meaningful avg score
router.get('/stats', requireAuth, async (req, res) => {
  try {
    const stats = await Session.getStatsForUser(req.session.userId);
    res.json({ stats });
  } catch (err) { res.status(500).json({ message: 'Server error' }); }
});

// GET /api/leaderboard
// Issue 8: Rank based only on COMPLETED sessions + show individual scores
router.get('/leaderboard', requireAuth, async (req, res) => {
  try {
    var results = await Session.aggregate([
      {
        // Issue 11: only completed sessions count for leaderboard
        $match: { endTime: { $exists: true }, completed: true, userName: { $exists: true, $ne: '' } }
      },
      {
        $group: {
          _id:           '$userName',
          totalSessions: { $sum: 1 },
          avgFocusScore: { $avg: '$focusScore' },
          totalMins:     { $sum: '$duration' }
        }
      },
      { $sort: { avgFocusScore: -1 } },
      { $limit: 10 },
      {
        $project: {
          _id: 0, username: '$_id',
          totalSessions: 1,
          avgFocusScore: { $round: ['$avgFocusScore', 1] },
          totalMins: 1
        }
      }
    ]);

    var ranked = results.map(function(e, i){ e.rank = i+1; return e; });
    res.json({ leaderboard: ranked });
  } catch (err) {
    console.error('Leaderboard error:', err);
    res.status(500).json({ message: 'Server error' });
  }
});

module.exports = router;
