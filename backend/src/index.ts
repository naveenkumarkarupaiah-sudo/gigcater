import './bootstrap';
import express from 'express';
import cors from 'cors';
import authRoutes from './routes/auth';
import profileRoutes from './routes/profile';
import eventRoutes from './routes/events';
import applicationRoutes from './routes/applications';
import uploadRoutes, { STORAGE_ROOT } from './routes/upload';
import complaintRoutes from './routes/complaints';
import adminRoutes from './routes/admin';
import { checkDatabaseConnection, prisma } from './prisma';

const app = express();
const PORT = process.env.PORT || 5000;

// Middleware
// CORS_ORIGIN accepts a comma-separated list so one backend can serve the
// production frontend and a separate staging frontend origin.
const configuredOrigins = (process.env.CORS_ORIGIN || '')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);
const allowedOrigins = configuredOrigins.length
  ? configuredOrigins
  : [process.env.NODE_ENV !== 'production' ? '*' : 'http://localhost:3000'];
app.use(cors({
  origin: allowedOrigins.length === 1 ? allowedOrigins[0] : allowedOrigins,
  credentials: true,
}));
app.use(express.json());

// Serves legacy locally-persisted mock uploads, read-only, and ONLY marketplace
// profile photos (any signed-in user may see those). Attendance photos, payment
// proofs and ID documents are sensitive: they are served exclusively by the
// authenticated, authorization-checked routes /api/upload/media-url and
// /api/profile/id-proof/:role/:userId. Anything else under /media is a 404.
const LEGACY_PUBLIC_MEDIA = /^uploads\/user_[A-Za-z0-9_-]+\/profilePhoto_\d+_[^/\\]+$/;

app.use(
  '/media',
  (req, res, next) => {
    const requested = req.path.replace(/^\/+/, '');
    if (!LEGACY_PUBLIC_MEDIA.test(requested)) {
      return res.status(404).json({ error: 'Not found' });
    }
    next();
  },
  express.static(STORAGE_ROOT, { dotfiles: 'deny', index: false })
);

// Health Check
app.get('/api/health', async (_req, res) => {
  let ready = false;
  try {
    // Verify that the Supabase identity migration is installed.
    await prisma.user.findFirst({ select: { supabaseUid: true } });
    ready = true;
  } catch {
    // Render keeps traffic off an instance until its database is ready.
  }
  res.status(ready ? 200 : 503).json({
    status: ready ? 'ok' : 'unavailable',
    service: 'GigCater API',
    timestamp: new Date().toISOString(),
  });
});

// Routes
app.use('/api/auth', authRoutes);
// Also mount without /api prefix for compatibility with frontend env config\napp.use('/auth', authRoutes);
app.use('/api/profile', profileRoutes);
app.use('/api/events', eventRoutes);
app.use('/api/applications', applicationRoutes);
app.use('/api/upload', uploadRoutes);
app.use('/api/complaints', complaintRoutes);
app.use('/api/admin', adminRoutes);

// Error Handling Middleware
app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
  // Raw-body parser rejects oversize uploads before the route handler runs.
  if (err?.type === 'entity.too.large') {
    return res.status(413).json({ error: 'File is too large. Maximum upload size is 10MB.' });
  }

  console.error('Unhandled Server Error:', err);
  res.status(500).json({ error: 'Internal Server Error' });
});

app.listen(PORT, async () => {
  console.log(`=================================`);
  console.log(`🚀 GigCater Backend API running on http://localhost:${PORT}`);
  await checkDatabaseConnection();
  console.log(`=================================`);
});
