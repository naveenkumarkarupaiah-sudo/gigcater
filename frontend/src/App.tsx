import React, { useState, useEffect } from 'react';
import { Header } from './components/Header';
import { AuthScreen } from './components/AuthScreen';
import { WorkerDashboard } from './components/WorkerDashboard';
import { AgentDashboard } from './components/AgentDashboard';
import { WorkerProfileScreen } from './components/WorkerProfileScreen';
import { AgentProfileScreen } from './components/AgentProfileScreen';
import { api, getAuthToken, removeAuthToken, setAuthToken, User } from './api';
import {
  LEGACY_ID_TOKEN_KEY,
  PENDING_ROLE_KEY,
  supabase,
} from './supabase';

export const App: React.FC = () => {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const [activeTab, setActiveTab] = useState<string>('browse');
  const [authError, setAuthError] = useState<string | null>(null);

  useEffect(() => {
    checkAuth();
  }, []);

  const applyUser = (loggedUser: User) => {
    setUser(loggedUser);
    setAuthError(null);
    if (loggedUser.role === 'AGENT') {
      setActiveTab('my-events');
    } else {
      setActiveTab('browse');
    }
  };

  const checkAuth = async () => {
    const token = getAuthToken();

    if (token) {
      try {
        const res = await api.getMe();
        setUser(res.user);
        if (res.user.role === 'AGENT') {
          setActiveTab('my-events');
        } else {
          setActiveTab('browse');
        }
      } catch (err) {
        removeAuthToken();
        setUser(null);
      } finally {
        setLoading(false);
      }
      return;
    }

    // No app JWT yet: complete a Supabase OAuth redirect if one just happened.
    try {
      const { data } = await supabase.auth.getSession();
      const session = data.session;

      if (!session) {
        setLoading(false);
        return;
      }

      const legacyIdToken = sessionStorage.getItem(LEGACY_ID_TOKEN_KEY);

      if (legacyIdToken) {
        // Linking an existing account requires both verified identities.
        const res = await api.linkLegacyIdentity(session.access_token, legacyIdToken);
        sessionStorage.removeItem(LEGACY_ID_TOKEN_KEY);
        localStorage.removeItem(PENDING_ROLE_KEY);
        setAuthToken(res.token);
        applyUser(res.user);
        return;
      }

      const pendingRole = localStorage.getItem(PENDING_ROLE_KEY);
      if (pendingRole !== 'WORKER' && pendingRole !== 'AGENT') {
        // Session without an explicit portal choice: let the user pick a portal.
        setLoading(false);
        return;
      }

      const res = await api.loginWithSupabase(session.access_token, pendingRole);
      localStorage.removeItem(PENDING_ROLE_KEY);
      setAuthToken(res.token);
      applyUser(res.user);
    } catch (err: any) {
      console.error('[AUTH] Supabase sign-in exchange failed:', err);
      sessionStorage.removeItem(LEGACY_ID_TOKEN_KEY);
      setAuthError(err.message || 'Sign-in failed. Please try again.');
      // Clear the Supabase session so a reload starts cleanly at the portal picker.
      await supabase.auth.signOut().catch(() => undefined);
      setUser(null);
    } finally {
      setLoading(false);
    }
  };

  const handleAuthSuccess = (loggedUser: User) => {
    applyUser(loggedUser);
  };

  const handleLogout = async () => {
    removeAuthToken();
    localStorage.removeItem(PENDING_ROLE_KEY);
    sessionStorage.removeItem(LEGACY_ID_TOKEN_KEY);
    await supabase.auth.signOut().catch(() => undefined);
    setUser(null);
  };

  if (loading) {
    return (
      <div className="min-h-screen bg-emerald-50 flex items-center justify-center text-xs font-bold text-emerald-800">
        Initializing GigCater Portal...
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[#f4f7f5] flex flex-col font-sans">
      <Header
        user={user}
        onLogout={handleLogout}
        activeTab={activeTab}
        setActiveTab={setActiveTab}
      />

      <main className="flex-1">
        {!user ? (
          <AuthScreen onSuccess={handleAuthSuccess} initialError={authError} />
        ) : user.role === 'WORKER' ? (
          activeTab === 'profile' ? (
            <WorkerProfileScreen
              userId={user.id}
              onProfileUpdated={() => {
                setUser({ ...user, hasProfile: true });
                setActiveTab('browse');
              }}
            />
          ) : (
            <WorkerDashboard
              user={user}
              activeTab={activeTab as 'browse' | 'my-applications'}
              onGoToProfile={() => setActiveTab('profile')}
            />
          )
        ) : activeTab === 'agent-profile' ? (
          <AgentProfileScreen
            onProfileUpdated={(agentProfile) => {
              setUser({ ...user, agentProfile, hasProfile: true });
              setActiveTab('my-events');
            }}
          />
        ) : (
          <AgentDashboard
            activeTab={activeTab as 'my-events' | 'create-event' | 'incoming-requests'}
            setActiveTab={setActiveTab}
          />
        )}
      </main>
    </div>
  );
};

export default App;
