const express = require('express');
const router  = express.Router();
const User    = require('../models/User');
const Session = require('../models/Session');
const requireAuth = require('../middleware/auth');

// POST /api/auth/signup
router.post('/signup', async (req, res) => {
  try {
    const { name, email, password } = req.body;
    if (!name || !email || !password) return res.status(400).json({ message: 'All fields are required' });
    if (name.trim().length < 2)       return res.status(400).json({ message: 'Name must be at least 2 characters' });
    if (!/^\S+@\S+\.\S+$/.test(email)) return res.status(400).json({ message: 'Invalid email address' });
    // Issue 2: enforce 8-char + uppercase + number + special
    if (password.length < 8)           return res.status(400).json({ message: 'Password must be at least 8 characters' });
    if (!/[A-Z]/.test(password))       return res.status(400).json({ message: 'Password must contain an uppercase letter' });
    if (!/[0-9]/.test(password))       return res.status(400).json({ message: 'Password must contain a number' });
    if (!/[!@#$%^&*]/.test(password))  return res.status(400).json({ message: 'Password must contain a special character (!@#$%^&*)' });

    const existing = await User.findOne({ email: email.toLowerCase() });
    if (existing) return res.status(400).json({ message: 'Email already registered' });

    const user = new User({ name: name.trim(), email: email.toLowerCase(), password });
    await user.save();
    req.session.userId   = user._id;
    req.session.userName = user.name;
    res.status(201).json({ message: 'Account created successfully', user: { id: user._id, name: user.name, email: user.email } });
  } catch (err) {
    console.error('Signup error:', err);
    res.status(500).json({ message: 'Server error' });
  }
});

// POST /api/auth/login
router.post('/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) return res.status(400).json({ message: 'Email and password are required' });
    const user = await User.findOne({ email: email.toLowerCase() });
    if (!user) return res.status(401).json({ message: 'Invalid email or password' });
    const isMatch = await user.comparePassword(password);
    if (!isMatch) return res.status(401).json({ message: 'Invalid email or password' });
    req.session.userId   = user._id;
    req.session.userName = user.name;
    res.json({ message: 'Login successful', user: { id: user._id, name: user.name, email: user.email } });
  } catch (err) {
    console.error('Login error:', err);
    res.status(500).json({ message: 'Server error' });
  }
});

// POST /api/auth/logout
router.post('/logout', (req, res) => {
  req.session.destroy((err) => {
    if (err) return res.status(500).json({ message: 'Logout failed' });
    res.clearCookie('connect.sid');
    res.json({ message: 'Logged out successfully' });
  });
});

// GET /api/auth/me
router.get('/me', requireAuth, async (req, res) => {
  try {
    const user = await User.findById(req.session.userId).select('-password');
    if (!user) return res.status(404).json({ message: 'User not found' });
    res.json({ user: { id: user._id, name: user.name, email: user.email, streak: user.streak || 0, lastSessionDate: user.lastSessionDate || null } });
  } catch (err) { res.status(500).json({ message: 'Server error' }); }
});

// PUT /api/auth/update-profile  (Issue 6: PUT operation for username/password update)
router.put('/update-profile', requireAuth, async (req, res) => {
  try {
    const { newName, newPassword, currentPassword } = req.body;
    if (!currentPassword) return res.status(400).json({ message: 'Current password is required' });

    const user = await User.findById(req.session.userId);
    if (!user) return res.status(404).json({ message: 'User not found' });

    const isMatch = await user.comparePassword(currentPassword);
    if (!isMatch) return res.status(401).json({ message: 'Current password is incorrect' });

    if (newName && newName.trim().length >= 2) {
      user.name = newName.trim();
      req.session.userName = user.name;
    }
    if (newPassword) {
      if (newPassword.length < 8)           return res.status(400).json({ message: 'New password must be at least 8 characters' });
      if (!/[A-Z]/.test(newPassword))       return res.status(400).json({ message: 'New password must contain an uppercase letter' });
      if (!/[0-9]/.test(newPassword))       return res.status(400).json({ message: 'New password must contain a number' });
      if (!/[!@#$%^&*]/.test(newPassword))  return res.status(400).json({ message: 'New password must contain a special character' });
      user.password = newPassword;
    }
    await user.save();
    res.json({ message: 'Profile updated successfully', name: user.name });
  } catch (err) {
    console.error('Update profile error:', err);
    res.status(500).json({ message: 'Server error' });
  }
});

// DELETE /api/auth/delete-account  (Issue 4: unregister/delete account)
router.delete('/delete-account', requireAuth, async (req, res) => {
  try {
    const { password } = req.body;
    if (!password) return res.status(400).json({ message: 'Password is required to delete account' });

    const user = await User.findById(req.session.userId);
    if (!user) return res.status(404).json({ message: 'User not found' });

    const isMatch = await user.comparePassword(password);
    if (!isMatch) return res.status(401).json({ message: 'Incorrect password' });

    // Delete all sessions belonging to this user
    await Session.deleteMany({ userId: req.session.userId });
    // Delete the user document
    await User.findByIdAndDelete(req.session.userId);
    // Destroy session
    req.session.destroy(() => {});
    res.json({ message: 'Account deleted successfully' });
  } catch (err) {
    console.error('Delete account error:', err);
    res.status(500).json({ message: 'Server error' });
  }
});

// POST /api/auth/update-streak
router.post('/update-streak', requireAuth, async (req, res) => {
  try {
    const user = await User.findById(req.session.userId);
    if (!user) return res.status(404).json({ message: 'User not found' });
    // Issue 10: use IST date for streak calculation
    var istNow = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
    var todayStr = istNow.toISOString().slice(0, 10);
    var lastDate = user.lastSessionDate;
    if (lastDate === todayStr) return res.json({ streak: user.streak });
    var yesterday = new Date(istNow); yesterday.setDate(yesterday.getDate() - 1);
    var yesterdayStr = yesterday.toISOString().slice(0, 10);
    user.streak = lastDate === yesterdayStr ? (user.streak || 0) + 1 : 1;
    user.lastSessionDate = todayStr;
    await user.save();
    res.json({ streak: user.streak });
  } catch (err) {
    console.error('Streak update error:', err);
    res.status(500).json({ message: 'Server error' });
  }
});

module.exports = router;
