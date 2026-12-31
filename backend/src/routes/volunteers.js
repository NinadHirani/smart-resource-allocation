const express = require('express');
const pool = require('../db/pool');
const auth = require('../middleware/auth');
const requireRole = require('../middleware/requireRole');
const { toArrayFilter } = require('../utils');

const router = express.Router();

router.get('/profile', auth, requireRole('volunteer'), async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM volunteer_profiles WHERE user_id = $1', [req.user.id]);
    if (result.rowCount === 0) {
      return res.status(404).json({ error: 'Profile not found' });
    }
    return res.json({ profile: result.rows[0] });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

router.put('/profile', auth, requireRole('volunteer'), async (req, res) => {
  const {
    display_name: displayName,
    phone,
    skills = [],
    availability = [],
    location_preference: locationPreference,
    bio,
    is_available: isAvailable,
  } = req.body;

  if (!displayName) {
    return res.status(400).json({ error: 'display_name is required' });
  }

  try {
    const result = await pool.query(
      `UPDATE volunteer_profiles
       SET display_name = $1,
           phone = $2,
           skills = $3,
           availability = $4,
           location_preference = $5,
           bio = $6,
           is_available = $7,
           updated_at = NOW()
       WHERE user_id = $8
       RETURNING *`,
      [
        displayName,
        phone || null,
        skills,
        availability,
        locationPreference || null,
        bio || null,
        typeof isAvailable === 'boolean' ? isAvailable : true,
        req.user.id,
      ]
    );

    if (result.rowCount === 0) {
      return res.status(404).json({ error: 'Profile not found' });
    }

    return res.json({ profile: result.rows[0] });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

router.get('/my-tasks', auth, requireRole('volunteer'), async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT
         vta.id AS assignment_id,
         vta.status AS assignment_status,
         vta.assigned_at,
         vta.completed_at AS assignment_completed_at,
         t.*
       FROM volunteer_task_assignments vta
       JOIN tasks t ON t.id = vta.task_id
       WHERE vta.volunteer_id = $1
       ORDER BY vta.assigned_at DESC`,
      [req.user.id]
    );

    return res.json({ tasks: result.rows });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

router.patch('/assignments/:assignment_id/complete', auth, requireRole('volunteer'), async (req, res) => {
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');

    // Acquire the task row first, exactly like matching and capacity edits.
    // Separate completions cannot calculate counts against stale task state.
    const taskResult = await client.query(
      `SELECT t.id, t.status, t.volunteer_count_needed
       FROM tasks t
       JOIN volunteer_task_assignments vta ON vta.task_id = t.id
       WHERE vta.id = $1 AND vta.volunteer_id = $2 FOR UPDATE OF t`,
      [req.params.assignment_id, req.user.id]
    );
    if (taskResult.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Assignment not found' });
    }
    const task = taskResult.rows[0];
    const existing = await client.query(
      'SELECT * FROM volunteer_task_assignments WHERE id = $1 AND volunteer_id = $2 FOR UPDATE',
      [req.params.assignment_id, req.user.id]
    );
    if (existing.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Assignment not found' });
    }
    const current = existing.rows[0];
    // Retries do not change the completion timestamp or reopen a closed task.
    if (current.status === 'completed') {
      await client.query('COMMIT');
      return res.json({ assignment: current });
    }
    if (current.status !== 'accepted' || !['open', 'in_progress'].includes(task.status)) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Assignment is no longer active' });
    }
    const assignment = await client.query(
      `UPDATE volunteer_task_assignments
       SET status = 'completed', completed_at = NOW()
       WHERE id = $1 AND volunteer_id = $2 AND status = 'accepted'
       RETURNING *`,
      [req.params.assignment_id, req.user.id]
    );
    const stats = await client.query(
      `SELECT COUNT(*) FILTER (WHERE status = 'completed')::int AS completed
       FROM volunteer_task_assignments WHERE task_id = $1`,
      [task.id]
    );
    if (stats.rows[0].completed >= (task.volunteer_count_needed || 1)) {
      await client.query("UPDATE tasks SET status = 'completed', completed_at = NOW() WHERE id = $1", [task.id]);
    } else {
      await client.query("UPDATE tasks SET status = 'in_progress' WHERE id = $1", [task.id]);
    }

    await client.query('COMMIT');
    return res.json({ assignment: assignment.rows[0] });
  } catch (error) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    console.error('Completion transaction failed', error.code || 'unknown');
    return res.status(500).json({ error: 'Internal server error' });
  } finally {
    client?.release();
  }
});

router.get('/', auth, requireRole('admin'), async (req, res) => {
  const { is_available: isAvailable, skills } = req.query;

  const params = [];
  const where = [];

  if (typeof isAvailable !== 'undefined') {
    params.push(isAvailable === 'true');
    where.push(`vp.is_available = $${params.length}`);
  }

  const skillFilters = toArrayFilter(skills);
  if (skillFilters.length > 0) {
    params.push(skillFilters);
    where.push(`vp.skills && $${params.length}::text[]`);
  }

  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';

  try {
    const result = await pool.query(
      `SELECT
         u.id AS user_id,
         vp.display_name,
         vp.skills,
         vp.availability,
         vp.location_preference,
         vp.bio,
         vp.is_available,
         vp.updated_at
       FROM users u
       JOIN volunteer_profiles vp ON vp.user_id = u.id
       ${whereSql}
       ORDER BY vp.updated_at DESC`,
      params
    );

    return res.json({ volunteers: result.rows });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

module.exports = router;
