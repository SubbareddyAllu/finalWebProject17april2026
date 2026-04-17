/* ============================================================
   FocusSync - Session Model (server/models/Session.js)
   FIXED:
   - Issue 11: `completed` boolean field to classify sessions
   - Issue 12: Incomplete sessions penalised by time-remaining formula
   - Issue 16: Accurate data fields
   ============================================================ */

const mongoose = require('mongoose');

const sessionSchema = new mongoose.Schema({
  roomId:   { type: String, required: true },
  userId:   { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  userName: { type: String, default: 'Anonymous' },

  startTime: { type: Date, required: true },
  endTime:   { type: Date },
  duration:  { type: Number },

  // Issue 11: was the session completed fully or ended early?
  completed: { type: Boolean, default: false },

  distractions:          { type: Number, default: 0 },
  focusScore:            { type: Number, default: 100 },
  actualDurationSecs:    { type: Number, default: 0 },
  distractionTimestamps: { type: [Number], default: [] },

  // Issue 13/16: accurate participant tracking
  usernames: { type: [String], default: [] },

  events: [{
    type:      { type: String, enum: ['join', 'leave', 'distraction'] },
    username:  { type: String },
    timestamp: { type: Date, default: Date.now }
  }],

  // Issue 8/15/16: per-user focus scores
  userScores: [{
    username:   { type: String },
    focusScore: { type: Number, default: 100 },
    leaveTime:  { type: Date }
  }]

}, { timestamps: true });


// Virtual: recomputedFocusScore
sessionSchema.virtual('recomputedFocusScore').get(function () {
  return Math.max(0, 100 - this.distractions * 10);
});


// Instance Method: calculateFocusScore
// Issue 12: penalise incomplete sessions based on % time completed
sessionSchema.methods.calculateFocusScore = function () {
  var plannedSecs = (this.duration || 0) * 60;
  var actualSecs  = this.actualDurationSecs || plannedSecs;
  var completionRatio = plannedSecs > 0 ? Math.min(1, actualSecs / plannedSecs) : 1;

  var baseScore = 100 - (this.distractions * 10);

  // Issue 12: if session ended early, apply penalty proportional to missed time
  var incompletePenalty = this.completed ? 0 : Math.round((1 - completionRatio) * 30);

  // Completion bonus (only for fully completed sessions)
  var completionBonus = this.completed ? Math.round(completionRatio * 10) : 0;

  return Math.max(0, Math.min(100, baseScore - incompletePenalty + completionBonus));
};


// Static: getStatsForUser (only count completed sessions for avg score)
sessionSchema.statics.getStatsForUser = async function (userId) {
  var sessions = await this.find({ userId, endTime: { $exists: true } });
  var completed = sessions.filter(function(s){ return s.completed; });
  var totalSessions     = sessions.length;
  var totalDistractions = sessions.reduce(function(a,s){ return a+(s.distractions||0); }, 0);
  var totalMins         = completed.reduce(function(a,s){ return a+(s.duration||0); }, 0);
  var avgScore          = completed.length > 0
    ? Math.round(completed.reduce(function(a,s){ return a+(s.focusScore||100); },0) / completed.length)
    : 0;
  return { totalSessions, totalDistractions, totalMins, avgScore };
};


// pre-save middleware
sessionSchema.pre('save', function (next) {
  if (this.endTime && this.startTime) {
    this.actualDurationSecs = Math.round((this.endTime - this.startTime) / 1000);
  }
  if (this.isModified('distractions') || this.isModified('endTime') || this.isModified('completed')) {
    this.focusScore = this.calculateFocusScore();
  }
  next();
});


module.exports = mongoose.model('Session', sessionSchema);
