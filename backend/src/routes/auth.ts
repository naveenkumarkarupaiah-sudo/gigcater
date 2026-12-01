import { Router, Response } from 'express';
import { prisma, isDbConnected } from '../prisma';
import { signToken, authenticate, AuthRequest } from '../middleware/auth';
import { Role } from '@prisma/client';
import { verifyFirebaseIdToken } from '../firebase';
import { verifySupabaseAccessToken } from '../supabase';
import {
  canAttachSupabaseUid,
  hasBothIdentityProofs,
  isEmptySupabasePlaceholder,
  isAllowedPortalRole,
  isPrismaUniqueConstraintError,
} from '../utils/identity';

const router = Router();

type SessionUser = {
  id: string;
  phone: string | null;
  role: Role;
  firebaseUid: string | null;
  supabaseUid: string | null;
  authEmail: string | null;
  workerProfile: any;
  agentProfile: any;
};

function sessionPayload(user: SessionUser) {
  return {
    token: signToken({ id: user.id, phone: user.phone, role: user.role }),
    user: {
      id: user.id,
      phone: user.phone,
      role: user.role,
      firebaseUid: user.firebaseUid,
      supabaseUid: user.supabaseUid,
      authEmail: user.authEmail,
      hasProfile: !!(user.workerProfile || user.agentProfile),
      workerProfile: user.workerProfile || null,
      agentProfile: user.agentProfile || null,
    },
  };
}

const userInclude = { workerProfile: true, agentProfile: true } as const;

// Disable legacy OTP authentication
router.post('/send-otp', (_req, res) => {
  return res.status(403).json({
    error: 'OTP authentication is disabled. Please sign in with Google.',
  });
});

router.post('/verify-otp', (_req, res) => {
  return res.status(403).json({
    error: 'OTP authentication is disabled. Please sign in with Google.',
  });
});

// POST /api/auth/google
// Accepts EITHER:
//   { accessToken, requestedRole }  -> Supabase session (new path)
//   { idToken, requestedRole }      -> legacy Firebase token (kept for rollback
//                                      and for linking existing accounts)
// Both paths return the same application JWT so every existing route,
// dashboard and role check keeps working unchanged.
router.post('/google', async (req, res) => {
  try {
    if (!isDbConnected) {
      return res.status(503).json({ error: 'Database service unavailable.' });
    }

    const { idToken, accessToken, requestedRole } = req.body ?? {};

    if (!isAllowedPortalRole(requestedRole)) {
      return res.status(400).json({
        error: 'Please select a valid Worker or Agent role.',
      });
    }

    const selectedRole: Role = requestedRole;

    if (accessToken !== undefined) {
      if (typeof accessToken !== 'string' || !accessToken.trim()) {
        return res.status(400).json({ error: 'Valid Supabase access token is required.' });
      }

      let supabaseUser;
      try {
        supabaseUser = await verifySupabaseAccessToken(accessToken.trim());
      } catch (error: any) {
        console.error('[AUTH] Supabase verification failed:', error.message || error);
        return res.status(401).json({ error: 'Invalid or expired Supabase access token.' });
      }

      let user = await prisma.user.findUnique({
        where: { supabaseUid: supabaseUser.id },
        include: userInclude,
      });

      if (!user) {
        // No automatic email-based linking: an unverified email must never grant
        // access to an existing account. Existing accounts are linked explicitly
        // through /api/auth/link-legacy.
        try {
          user = await prisma.user.create({
            data: {
              supabaseUid: supabaseUser.id,
              authEmail: supabaseUser.email,
              phone: null,
              role: selectedRole,
            },
            include: userInclude,
          });
        } catch (error: any) {
          // A concurrent first sign-in already created this identity.
          if (isPrismaUniqueConstraintError(error)) {
            return res.status(409).json({
              error: 'This sign-in is already being completed. Please try again.',
            });
          }
          throw error;
        }

        console.log(`[AUTH] Created Supabase user: ${user.id} (Role: ${user.role})`);
      } else {
        if (user.role === 'ADMIN') {
          return res.status(403).json({
            error: 'Admin accounts cannot use Worker/Agent role switching.',
          });
        }

        if (user.role !== selectedRole) {
          user = await prisma.user.update({
            where: { id: user.id },
            data: { role: selectedRole },
            include: userInclude,
          });
          console.log(`[AUTH] Switched Supabase user ${user.id} to ${user.role}`);
        } else {
          console.log(`[AUTH] Returning Supabase user: ${user.id} (Role: ${user.role})`);
        }

        // Keep the informational email current if Supabase reports one.
        if (supabaseUser.email && user.authEmail !== supabaseUser.email) {
          user = await prisma.user.update({
            where: { id: user.id },
            data: { authEmail: supabaseUser.email },
            include: userInclude,
          });
        }
      }

      return res.json({
        message: 'Authentication successful',
        ...sessionPayload(user as SessionUser),
      });
    }

    // ---- Legacy Firebase path (kept until the Supabase cutover is verified) ----
    if (typeof idToken !== 'string' || !idToken.trim()) {
      return res.status(400).json({
        error: 'Valid Supabase access token or Firebase ID token is required.',
      });
    }

    let decodedToken;
    try {
      decodedToken = await verifyFirebaseIdToken(idToken.trim());
    } catch (error: any) {
      console.error('[AUTH] Firebase verification failed:', error.message || error);
      return res.status(401).json({
        error: 'Invalid or expired Google authentication token.',
      });
    }

    const { uid } = decodedToken;
    if (!uid) {
      return res.status(401).json({ error: 'Verified Firebase user ID is missing.' });
    }

    let user = await prisma.user.findUnique({
      where: { firebaseUid: uid },
      include: userInclude,
    });

    if (!user) {
      try {
        user = await prisma.user.create({
          data: { firebaseUid: uid, phone: null, role: selectedRole },
          include: userInclude,
        });
      } catch (error: any) {
        if (isPrismaUniqueConstraintError(error)) {
          return res.status(409).json({
            error: 'This sign-in is already being completed. Please try again.',
          });
        }
        throw error;
      }

      console.log(`[AUTH] Created Google user: ${user.id} (Role: ${user.role})`);
    } else {
      if (user.role === 'ADMIN') {
        return res.status(403).json({
          error: 'Admin accounts cannot use Worker/Agent role switching.',
        });
      }

      if (user.role !== selectedRole) {
        user = await prisma.user.update({
          where: { id: user.id },
          data: { role: selectedRole },
          include: userInclude,
        });
        console.log(`[AUTH] Switched Google user ${user.id} to ${user.role}`);
      } else {
        console.log(`[AUTH] Returning Google user: ${user.id} (Role: ${user.role})`);
      }
    }

    return res.json({
      message: 'Authentication successful',
      ...sessionPayload(user as SessionUser),
    });
  } catch (error: any) {
    console.error('[AUTH] Google Sign-In error:', error);
    return res.status(500).json({
      error: 'Internal server error during authentication.',
    });
  }
});

// POST /api/auth/link-legacy
// Attaches a Supabase identity to an existing Firebase-backed account. Requires
// BOTH verified tokens, so ownership of each identity is proven. This endpoint
// never changes the user's role and never merges accounts by email.
router.post('/link-legacy', async (req, res) => {
  try {
    if (!isDbConnected) {
      return res.status(503).json({ error: 'Database service unavailable.' });
    }

    const { accessToken, idToken } = req.body ?? {};
    if (typeof accessToken !== 'string' || typeof idToken !== 'string') {
      return res.status(400).json({
        error: 'Both a Supabase access token and a Firebase ID token are required to link an existing account.',
      });
    }

    let supabaseUser;
    let firebaseUser;
    try {
      supabaseUser = await verifySupabaseAccessToken(accessToken.trim());
    } catch (error: any) {
      console.error('[AUTH] Link: Supabase verification failed:', error.message || error);
      return res.status(401).json({ error: 'Invalid or expired Supabase access token.' });
    }

    try {
      firebaseUser = await verifyFirebaseIdToken(idToken.trim());
    } catch (error: any) {
      console.error('[AUTH] Link: Firebase verification failed:', error.message || error);
      return res.status(401).json({ error: 'Invalid or expired Firebase ID token.' });
    }

    if (!hasBothIdentityProofs(supabaseUser.id, firebaseUser.uid)) {
      return res.status(401).json({ error: 'Could not verify both identities.' });
    }

    const legacyUser = await prisma.user.findUnique({
      where: { firebaseUid: firebaseUser.uid },
      include: userInclude,
    });

    if (!legacyUser) {
      return res.status(404).json({
        error: 'No existing GigCater account is associated with this Google identity.',
      });
    }

    if (!canAttachSupabaseUid(legacyUser.supabaseUid, supabaseUser.id)) {
      return res.status(409).json({
        error: 'This GigCater account is already linked to a different Supabase identity.',
      });
    }

    const conflicting = await prisma.user.findUnique({
      where: { supabaseUid: supabaseUser.id },
      include: {
        workerProfile: true,
        agentProfile: true,
        _count: { select: { eventsCreated: true, applications: true } },
      },
    });

    if (conflicting && conflicting.id !== legacyUser.id) {
      // An existing user's first Supabase sign-in creates an empty Supabase-only
      // row. If that row has no history, release its link so this verified
      // identity can be attached to the legacy account instead of leaving the
      // user permanently blocked. The row itself is kept (never deleted), and a
      // row with any profile, event or application history still conflicts.
      if (!isEmptySupabasePlaceholder(conflicting)) {
        return res.status(409).json({
          error: 'This Supabase identity is already linked to another GigCater account.',
        });
      }

      await prisma.user.update({
        where: { id: conflicting.id },
        data: { supabaseUid: null },
      });

      console.log(
        `[AUTH] Released empty Supabase-only account ${conflicting.id} so the verified legacy account can be linked`
      );
    }

    let linkedUser;
    try {
      linkedUser = await prisma.user.update({
        where: { id: legacyUser.id },
        data: {
          supabaseUid: supabaseUser.id,
          authEmail: supabaseUser.email,
        },
        include: userInclude,
      });
    } catch (error: any) {
      // Another request attached this identity first: a conflict, not a 500.
      if (isPrismaUniqueConstraintError(error)) {
        return res.status(409).json({
          error: 'This Supabase identity was just linked to another GigCater account. Please sign in again.',
        });
      }
      throw error;
    }

    console.log(`[AUTH] Linked Firebase user ${legacyUser.id} to Supabase identity`);

    return res.json({
      message: 'Existing account linked to Google sign-in successfully.',
      ...sessionPayload(linkedUser as SessionUser),
    });
  } catch (error: any) {
    console.error('[AUTH] Legacy link error:', error);
    return res.status(500).json({ error: 'Failed to link the existing account.' });
  }
});

// POST /api/auth/switch-role
router.post(
  '/switch-role',
  authenticate,
  async (req: AuthRequest, res: Response) => {
    try {
      if (!isDbConnected) {
        return res.status(503).json({ error: 'Database service unavailable.' });
      }

      const { role } = req.body ?? {};

      if (!isAllowedPortalRole(role)) {
        return res.status(400).json({ error: 'Invalid role selection.' });
      }

      const userId = req.user!.id;

      const currentUser = await prisma.user.findUnique({
        where: { id: userId },
        include: userInclude,
      });

      if (!currentUser) {
        return res.status(404).json({ error: 'User account not found.' });
      }

      // Never switch an Admin through this public endpoint
      if (currentUser.role === 'ADMIN') {
        return res.status(403).json({
          error: 'Admin accounts cannot switch through this endpoint.',
        });
      }

      const updatedUser = await prisma.user.update({
        where: { id: userId },
        data: { role },
        include: userInclude,
      });

      return res.json({
        message: `Active mode switched to ${role}`,
        ...sessionPayload(updatedUser as SessionUser),
        activeMode: role,
      });
    } catch (error: any) {
      console.error('[AUTH] Role switch error:', error);
      return res.status(500).json({ error: 'Failed to switch user mode.' });
    }
  }
);

// GET /api/auth/me
router.get('/me', authenticate, async (req: AuthRequest, res: Response) => {
  try {
    if (!req.user) {
      return res.status(401).json({ error: 'Not authenticated.' });
    }

    if (!isDbConnected) {
      return res.status(503).json({ error: 'Database service unavailable.' });
    }

    const user = await prisma.user.findUnique({
      where: { id: req.user.id },
      include: userInclude,
    });

    if (!user) {
      return res.status(404).json({ error: 'User not found.' });
    }

    return res.json({
      user: {
        id: user.id,
        phone: user.phone,
        role: user.role,
        firebaseUid: user.firebaseUid,
        supabaseUid: user.supabaseUid,
        authEmail: user.authEmail,
        hasProfile: !!(user.workerProfile || user.agentProfile),
        workerProfile: user.workerProfile || null,
        agentProfile: user.agentProfile || null,
      },
    });
  } catch (error: any) {
    console.error('[AUTH] Fetch user error:', error);
    return res.status(500).json({ error: 'Failed to retrieve user details.' });
  }
});

export default router;
