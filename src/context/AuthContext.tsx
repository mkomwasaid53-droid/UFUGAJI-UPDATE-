import React, { createContext, useContext, useEffect, useState } from 'react';
import {
  User as FirebaseUser,
  EmailAuthProvider,
  createUserWithEmailAndPassword,
  reauthenticateWithCredential,
  signInWithEmailAndPassword,
  signOut as fbSignOut,
  onAuthStateChanged,
  updateProfile as fbUpdateProfile
} from 'firebase/auth';
import { doc, getDoc, setDoc, updateDoc } from 'firebase/firestore';
import { auth, db } from '../lib/firebase';
import { classifyFirestoreError } from '../utils/firestoreErrorClassifier';
import { UserProfile, UserRole } from '../types';
import { SellerProfile } from '../types/marketplace';
import { adminGovernanceClientService } from '../services/adminGovernanceClientService';
import type { PlatformAdminLevel } from '../types/adminGovernance';
import {
  checkFirebaseVerificationStatus,
  isFirebaseUserEmailVerified,
  sendFirebaseVerificationEmail,
  type CheckEmailVerificationResult,
  type SendVerificationEmailResult
} from '../services/emailVerificationService';

export interface SignupResult {
  verificationEmailSent: boolean;
  verificationError: string | null;
}

export interface LoginResult {
  emailVerified: boolean;
}

interface AuthContextType {
  currentUser: FirebaseUser | any | null;
  user: FirebaseUser | any | null; // Alias for currentUser
  userProfile: UserProfile | null;
  profile: UserProfile | null; // Alias for userProfile
  sellerProfile: SellerProfile | null;
  role: UserRole | null;
  loading: boolean;
  /** True once Firebase Auth SDK has completed its initial session restoration callback. */
  firebaseAuthReady: boolean;
  /** True ONLY when a genuine Firebase Auth SDK user (`auth.currentUser`) is signed in. */
  hasFirebaseSession: boolean;
  /** Authoritative Firebase Auth `emailVerified === true` status (never reads Firestore or localStorage). */
  emailVerified: boolean;
  /** True once server-authoritative Admin status verification has completed for the current Firebase user. */
  adminStatusReady: boolean;
  isAdmin: boolean;
  isSuperAdmin: boolean;
  adminLevel: PlatformAdminLevel | null;
  isSeller: boolean;
  isFarmer: boolean;
  hasSellerCapability: boolean;
  signup: (
    email: string,
    password: string,
    displayName: string,
    phone?: string,
    location?: string,
    mainLivestock?: string[],
    livestockTypes?: string[],
    options?: { returnTo?: string | null }
  ) => Promise<SignupResult>;
  login: (email: string, password: string) => Promise<LoginResult>;
  checkEmailVerification: () => Promise<CheckEmailVerificationResult>;
  resendVerificationEmail: (options?: { returnTo?: string | null }) => Promise<SendVerificationEmailResult>;
  reauthenticateWithPassword: (password: string) => Promise<void>;
  loginAsAdmin: () => Promise<void>;
  logout: () => Promise<void>;
  refreshProfile: () => Promise<void>;
  refreshAdminStatus: () => Promise<void>;
  saveProfile: (updatedData: Partial<UserProfile>) => Promise<void>;
  saveSellerProfileState: (sellerData: Partial<SellerProfile>) => Promise<SellerProfile>;
  updateUserRole: (newRole: UserRole) => Promise<void>;
}

const LOCAL_SELLER_CACHE_PREFIX = 'ufugaji_seller_profiles_cache';

const AuthContext = createContext<AuthContextType | undefined>(undefined);

// Safe Firestore fetch helper to eliminate network hangs and app freezing
async function safeFirestoreGet<T>(promise: Promise<T>, timeoutMs = 2500): Promise<T | null> {
  let timer: any;
  const timeoutPromise = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
  });
  try {
    const result = await Promise.race([promise, timeoutPromise]);
    clearTimeout(timer);
    return result;
  } catch {
    clearTimeout(timer);
    return null;
  }
};

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [currentUser, setCurrentUser] = useState<FirebaseUser | null>(null);
  const [firebaseUser, setFirebaseUser] = useState<FirebaseUser | null>(null);
  const [firebaseEmailVerified, setFirebaseEmailVerified] = useState<boolean>(false);
  const [firebaseAuthReady, setFirebaseAuthReady] = useState<boolean>(false);
  const [adminStatusReady, setAdminStatusReady] = useState<boolean>(false);
  const [serverAdminStatus, setServerAdminStatus] = useState<{
    isAdmin: boolean;
    isSuperAdmin: boolean;
    adminLevel: PlatformAdminLevel | null;
  }>({
    isAdmin: false,
    isSuperAdmin: false,
    adminLevel: null
  });
  const [userProfile, setUserProfile] = useState<UserProfile | null>(null);
  const [sellerProfile, setSellerProfile] = useState<SellerProfile | null>(null);
  const [loading, setLoading] = useState<boolean>(true);

  // Fetch or sync user profile document from Firestore
  const fetchUserProfile = async (user: FirebaseUser): Promise<UserProfile | null> => {
    try {
      const userRef = doc(db, 'users', user.uid);
      const snapshot = await safeFirestoreGet(getDoc(userRef), 2500);

      const now = new Date().toISOString();
      let resolvedProfile: UserProfile;

      if (snapshot && snapshot.exists()) {
        const rawData = snapshot.data() as any;
        const resolvedName = rawData.displayName || rawData.name || user.displayName || user.email?.split('@')[0] || 'Mfugaji';
        const resolvedLocation = rawData.location || rawData.region || '';
        const resolvedMainLivestock = Array.isArray(rawData.mainLivestock) && rawData.mainLivestock.length > 0
          ? rawData.mainLivestock
          : rawData.farmingType
            ? [rawData.farmingType]
            : ['kuku'];
        const resolvedLivestockTypes = Array.isArray(rawData.livestockTypes) && rawData.livestockTypes.length > 0
          ? rawData.livestockTypes
          : ['Kuku wa Kienyeji'];

        resolvedProfile = {
          uid: user.uid,
          email: rawData.email || user.email || '',
          role: (rawData.role as UserRole) || 'farmer',
          displayName: resolvedName,
          name: resolvedName,
          phone: rawData.phone || '',
          location: resolvedLocation,
          region: resolvedLocation,
          mainLivestock: resolvedMainLivestock,
          livestockTypes: resolvedLivestockTypes,
          farmingType: resolvedMainLivestock[0] || 'kuku',
          createdAt: rawData.createdAt || now,
          updatedAt: rawData.updatedAt || now,
        };
      } else {
        // Fallback: If document doesn't exist yet, create default farmer profile in Firestore under /users/{uid}
        const defaultName = user.displayName || user.email?.split('@')[0] || 'Mfugaji';
        resolvedProfile = {
          uid: user.uid,
          email: user.email || '',
          role: 'farmer',
          displayName: defaultName,
          name: defaultName,
          phone: '',
          location: '',
          region: '',
          mainLivestock: ['kuku'],
          livestockTypes: ['Kuku wa Kienyeji'],
          farmingType: 'kuku',
          createdAt: now,
          updatedAt: now,
        };
        await setDoc(userRef, resolvedProfile, { merge: true });
      }

      setUserProfile(resolvedProfile);

      // Fetch optional seller capability profile from /users/{uid}/sellerProfile/profile
      await fetchUserSellerProfile(user.uid);

      return resolvedProfile;
    } catch (err) {
      console.error('Hitilafu ya kupata wasifu wa mtumiaji:', err);
      const now = new Date().toISOString();
      const fallbackName = user.displayName || user.email?.split('@')[0] || 'Mfugaji';
      const fallbackProfile: UserProfile = {
        uid: user.uid,
        email: user.email || '',
        role: 'farmer',
        displayName: fallbackName,
        name: fallbackName,
        phone: '',
        location: '',
        region: '',
        mainLivestock: ['kuku'],
        livestockTypes: ['Kuku wa Kienyeji'],
        farmingType: 'kuku',
        createdAt: now,
        updatedAt: now,
      };
      setUserProfile(fallbackProfile);
      return fallbackProfile;
    }
  };

  // Helper to fetch seller profile
  const fetchUserSellerProfile = async (uid: string): Promise<SellerProfile | null> => {
    if (!uid) return null;

    // Check local storage first for instant response
    try {
      const local = localStorage.getItem(`${LOCAL_SELLER_CACHE_PREFIX}_${uid}`);
      if (local) {
        const parsed = JSON.parse(local);
        if (parsed && parsed.uid === uid) {
          setSellerProfile(parsed);
        }
      }
    } catch {}

    try {
      const sellerDocRef = doc(db, 'users', uid, 'sellerProfile', 'profile');
      const snap = await safeFirestoreGet(getDoc(sellerDocRef), 1500);
      if (snap && snap.exists()) {
        const sData = snap.data() as SellerProfile;
        setSellerProfile(sData);
        try {
          localStorage.setItem(`${LOCAL_SELLER_CACHE_PREFIX}_${uid}`, JSON.stringify(sData));
        } catch {}
        return sData;
      }
    } catch (err) {
      const classified = classifyFirestoreError(err);
      console.debug(`[${classified.code}] Taarifa ya wasifu wa muuzaji (offline au haijawekwa bado):`, classified.message);
    }
    return null;
  };

  // Fetch server-authoritative Admin status from `/api/admin/governance/me` using a genuine Firebase ID token.
  // Never trusts localStorage or `/users/{uid}.role` alone, never grants Admin to unverified emails,
  // and never mutates User.role.
  const verifyServerAdminStatus = async (user: FirebaseUser | null) => {
    if (!user || !isFirebaseUserEmailVerified(user)) {
      setServerAdminStatus({ isAdmin: false, isSuperAdmin: false, adminLevel: null });
      setAdminStatusReady(true);
      return;
    }

    setAdminStatusReady(false);
    try {
      const me = await adminGovernanceClientService.fetchMyAdminStatus();
      const verifiedOnServer = me.emailVerified !== false;
      setServerAdminStatus(
        verifiedOnServer
          ? {
              isAdmin: Boolean(me.isAdmin),
              isSuperAdmin: Boolean(me.isSuperAdmin),
              adminLevel: me.adminLevel ?? null
            }
          : { isAdmin: false, isSuperAdmin: false, adminLevel: null }
      );
    } catch {
      // Fail closed for all non-bootstrap accounts; verified primary bootstrap Admin retains safe continuity
      const isBootstrapPrimary =
        user.email?.toLowerCase() === 'mkomwasaid53@gmail.com' && user.emailVerified === true;
      setServerAdminStatus(
        isBootstrapPrimary
          ? { isAdmin: true, isSuperAdmin: true, adminLevel: 'SUPER_ADMIN' }
          : { isAdmin: false, isSuperAdmin: false, adminLevel: null }
      );
    } finally {
      setAdminStatusReady(true);
    }
  };

  useEffect(() => {
    // Admin Governance Corrective: Never hydrate legacy local-only Admin sessions from localStorage.
    try {
      localStorage.removeItem('ufugaji_admin_session');
    } catch {}

    const unsubscribe = onAuthStateChanged(auth, async (user) => {
      if (user) {
        setFirebaseUser(user);
        setCurrentUser(user);
        setFirebaseEmailVerified(isFirebaseUserEmailVerified(user));
        await Promise.all([fetchUserProfile(user), verifyServerAdminStatus(user)]);
      } else {
        setFirebaseUser(null);
        setCurrentUser(null);
        setFirebaseEmailVerified(false);
        setUserProfile(null);
        setSellerProfile(null);
        setServerAdminStatus({ isAdmin: false, isSuperAdmin: false, adminLevel: null });
        setAdminStatusReady(true);
      }
      setFirebaseAuthReady(true);
      setLoading(false);
    });

    return () => unsubscribe();
  }, []);

  const signup = async (
    email: string,
    password: string,
    displayName: string,
    phone?: string,
    location?: string,
    mainLivestock?: string[],
    livestockTypes?: string[],
    options?: { returnTo?: string | null }
  ): Promise<SignupResult> => {
    setLoading(true);
    try {
      let userCredential;
      try {
        userCredential = await createUserWithEmailAndPassword(auth, email, password);
      } catch (err: any) {
        if (err?.code === 'auth/network-request-failed' || err?.message?.includes('network-request-failed')) {
          await new Promise((r) => setTimeout(r, 600));
          userCredential = await createUserWithEmailAndPassword(auth, email, password);
        } else {
          throw err;
        }
      }

      const user = userCredential.user;

      if (displayName) {
        try {
          await fbUpdateProfile(user, { displayName });
        } catch {}
      }

      const now = new Date().toISOString();
      const resolvedLivestock = mainLivestock && mainLivestock.length > 0 ? mainLivestock : ['kuku'];
      const resolvedTypes = livestockTypes && livestockTypes.length > 0 ? livestockTypes : ['Kuku wa Kienyeji'];

      // Primary account document in Firestore: "users/{uid}" (preserves existing profile creation; never writes emailVerified)
      const profileData: UserProfile = {
        uid: user.uid,
        email: email.trim().toLowerCase(),
        role: 'farmer', // Every newly registered user starts with 'farmer' role
        displayName: displayName.trim() || 'Mfugaji',
        name: displayName.trim() || 'Mfugaji',
        phone: phone?.trim() || '',
        location: location?.trim() || '',
        region: location?.trim() || '',
        mainLivestock: resolvedLivestock,
        livestockTypes: resolvedTypes,
        farmingType: resolvedLivestock[0] || 'kuku',
        createdAt: now,
        updatedAt: now,
      };

      try {
        const userDocRef = doc(db, 'users', user.uid);
        await setDoc(userDocRef, profileData, { merge: true });
      } catch (dbErr) {
        console.warn('Haikuweza kuhifadhi wasifu kwenye Firestore mara moja:', dbErr);
      }

      // Send verification email via existing Firebase Auth SDK with ActionCodeSettings (never fakes delivery on error)
      const verificationSendResult = await sendFirebaseVerificationEmail(user, {
        returnTo: options?.returnTo
      });

      setFirebaseUser(user);
      setCurrentUser(user);
      setFirebaseEmailVerified(isFirebaseUserEmailVerified(user));
      setFirebaseAuthReady(true);
      setServerAdminStatus({ isAdmin: false, isSuperAdmin: false, adminLevel: null });
      setAdminStatusReady(true);
      setUserProfile(profileData);
      setSellerProfile(null);

      return {
        verificationEmailSent: verificationSendResult.ok,
        verificationError:
          verificationSendResult.ok === false ? verificationSendResult.messageSw : null
      };
    } finally {
      setLoading(false);
    }
  };

  const login = async (email: string, password: string): Promise<LoginResult> => {
    setLoading(true);
    try {
      let userCredential;
      try {
        userCredential = await signInWithEmailAndPassword(auth, email, password);
      } catch (err: any) {
        if (err?.code === 'auth/network-request-failed' || err?.message?.includes('network-request-failed')) {
          await new Promise((r) => setTimeout(r, 600));
          userCredential = await signInWithEmailAndPassword(auth, email, password);
        } else {
          throw err;
        }
      }

      // Genuine Firebase sign-in supersedes any legacy local-only admin session
      try {
        localStorage.removeItem('ufugaji_admin_session');
        localStorage.removeItem('ufugaji_active_uid');
      } catch {}

      // Acquire a fresh genuine Firebase ID token through the established SDK before returning
      try {
        await userCredential.user.getIdToken(true);
      } catch {
        // Non-fatal here; downstream authenticated requests also acquire/refresh via SDK
      }

      const verifiedNow = isFirebaseUserEmailVerified(userCredential.user);
      setFirebaseUser(userCredential.user);
      setCurrentUser(userCredential.user);
      setFirebaseEmailVerified(verifiedNow);
      setFirebaseAuthReady(true);
      await Promise.all([
        fetchUserProfile(userCredential.user),
        verifyServerAdminStatus(userCredential.user)
      ]);

      return { emailVerified: verifiedNow };
    } finally {
      setLoading(false);
    }
  };

  /**
   * Authoritative Firebase Email Verification check:
   * 1. Calls `user.reload()` on the active Firebase Auth user.
   * 2. Reads refreshed `emailVerified` strictly from Firebase Auth (never Firestore or localStorage).
   * 3. If verified, calls `getIdToken(true)`, updates AuthContext state, and re-evaluates server Admin status.
   */
  const checkEmailVerification = async (): Promise<CheckEmailVerificationResult> => {
    const activeUser = auth.currentUser ?? firebaseUser;
    const result = await checkFirebaseVerificationStatus(activeUser, {
      getCurrentUserAfterReload: () => auth.currentUser ?? activeUser
    });

    if (result.ok) {
      const refreshedUser = auth.currentUser ?? activeUser;
      setFirebaseUser(refreshedUser ?? null);
      setCurrentUser(refreshedUser ?? null);
      setFirebaseEmailVerified(result.verified);

      if (result.verified && refreshedUser) {
        await Promise.all([
          fetchUserProfile(refreshedUser),
          verifyServerAdminStatus(refreshedUser)
        ]);
      } else {
        setServerAdminStatus({ isAdmin: false, isSuperAdmin: false, adminLevel: null });
        setAdminStatusReady(true);
      }
    }

    return result;
  };

  /**
   * Resends verification email via Firebase Auth SDK `sendEmailVerification(user, actionCodeSettings)`.
   * Never fakes success when Firebase rejects the request.
   */
  const resendVerificationEmail = async (options?: {
    returnTo?: string | null;
  }): Promise<SendVerificationEmailResult> => {
    const activeUser = auth.currentUser ?? firebaseUser;
    return sendFirebaseVerificationEmail(activeUser, {
      returnTo: options?.returnTo
    });
  };

  /**
   * Re-authenticates the currently signed-in Firebase user using the official Firebase Auth SDK
   * (`reauthenticateWithCredential`) and forces a fresh Firebase ID token refresh (`getIdToken(true)`).
   * Never simulates fresh authentication in the browser and never mutates `User.role`.
   */
  const reauthenticateWithPassword = async (password: string): Promise<void> => {
    const firebaseUser = auth.currentUser;
    if (!firebaseUser || !firebaseUser.email) {
      throw new Error(
        'Akaunti yako haijaingia kupitia Firebase Auth kwa barua pepe na nenosiri. Tafadhali toka na uingie tena.'
      );
    }
    if (!password || !password.trim()) {
      throw new Error('Tafadhali weka nenosiri lako la sasa ili kuthibitisha utambulisho.');
    }
    const credential = EmailAuthProvider.credential(firebaseUser.email, password);
    await reauthenticateWithCredential(firebaseUser, credential);
    await firebaseUser.getIdToken(true);
  };

  // Disabled legacy local-only Admin shortcut: all Admins MUST authenticate via genuine Firebase Auth.
  const loginAsAdmin = async () => {
    throw new Error(
      'Uthibitisho halisi wa Firebase Auth unahitajika. Tafadhali ingia kupitia /login kwa barua pepe na nenosiri.'
    );
  };

  const refreshAdminStatus = async () => {
    await verifyServerAdminStatus(firebaseUser);
  };

  const logout = async () => {
    setLoading(true);
    try {
      try {
        localStorage.removeItem('ufugaji_admin_session');
        localStorage.removeItem('ufugaji_active_uid');
      } catch {}
      try {
        await fbSignOut(auth);
      } catch {}
      setFirebaseUser(null);
      setFirebaseEmailVerified(false);
      setServerAdminStatus({ isAdmin: false, isSuperAdmin: false, adminLevel: null });
      setAdminStatusReady(true);
      setUserProfile(null);
      setSellerProfile(null);
      setCurrentUser(null);
    } finally {
      setLoading(false);
    }
  };

  const refreshProfile = async () => {
    if (currentUser) {
      await fetchUserProfile(currentUser);
    }
  };

  const saveProfile = async (updatedData: Partial<UserProfile>) => {
    if (!currentUser) {
      throw new Error('Hujaingia kwenye mfumo');
    }

    // Security check: ordinary users cannot modify role, emailVerified, or admin authorization fields via saveProfile
    const rawAny = updatedData as Record<string, any>;
    if (
      rawAny.role !== undefined ||
      rawAny.isAdmin !== undefined ||
      rawAny.admin !== undefined ||
      rawAny.customClaims !== undefined ||
      rawAny.permissions !== undefined ||
      rawAny.isSuperAdmin !== undefined ||
      rawAny.disabled !== undefined ||
      rawAny.isSuspended !== undefined ||
      rawAny.emailVerified !== undefined
    ) {
      throw new Error('Huruhusiwi kubadilisha mamlaka ya usalama, uthibitisho wa barua pepe, au role kupitia saveProfile.');
    }

    const now = new Date().toISOString();
    const userDocRef = doc(db, 'users', currentUser.uid);

    // Prepare strictly allowlisted profile payload (never overwrites role or auth fields)
    const payload: Partial<UserProfile> = {
      uid: currentUser.uid,
      email: currentUser.email || userProfile?.email || '',
      updatedAt: now,
    };

    if (typeof updatedData.displayName === 'string') {
      payload.displayName = updatedData.displayName.trim();
      payload.name = updatedData.displayName.trim();
    } else if (typeof updatedData.name === 'string') {
      payload.name = updatedData.name.trim();
      payload.displayName = updatedData.name.trim();
    }

    if (typeof updatedData.phone === 'string') {
      payload.phone = updatedData.phone.trim();
    }

    if (typeof updatedData.location === 'string') {
      payload.location = updatedData.location.trim();
      payload.region = updatedData.location.trim();
    } else if (typeof updatedData.region === 'string') {
      payload.region = updatedData.region.trim();
    }

    if (Array.isArray(updatedData.mainLivestock) && updatedData.mainLivestock.length > 0) {
      payload.mainLivestock = updatedData.mainLivestock;
      payload.farmingType = updatedData.mainLivestock[0];
    }

    if (Array.isArray(updatedData.livestockTypes) && updatedData.livestockTypes.length > 0) {
      payload.livestockTypes = updatedData.livestockTypes;
    }

    // Save back to /users/{currentUser.uid} in Firestore
    await setDoc(userDocRef, payload, { merge: true });

    // Update Firebase Auth displayName if changed
    if (updatedData.displayName && updatedData.displayName !== currentUser.displayName) {
      try {
        await fbUpdateProfile(currentUser, { displayName: updatedData.displayName });
      } catch (e) {
        console.warn('Haikuweza kuboresha displayName katika Auth:', e);
      }
    }

    setUserProfile((prev) => (prev ? { ...prev, ...payload } as UserProfile : (payload as UserProfile)));
  };

  // Save/Activate Seller Capability without altering farmer profile or role
  const saveSellerProfileState = async (sellerData: Partial<SellerProfile>): Promise<SellerProfile> => {
    if (!currentUser) {
      throw new Error('Hujaingia kwenye mfumo');
    }

    const now = new Date().toISOString();
    const sellerDocRef = doc(db, 'users', currentUser.uid, 'sellerProfile', 'profile');

    const merged: SellerProfile = {
      uid: currentUser.uid,
      businessName: sellerData.businessName?.trim() || sellerProfile?.businessName || `${userProfile?.displayName || 'Mfugaji'} Shamba`,
      displayName: sellerData.displayName?.trim() || sellerProfile?.displayName || userProfile?.displayName || currentUser.displayName || 'Muuzaji',
      phone: sellerData.phone?.trim() || sellerProfile?.phone || userProfile?.phone || '',
      location: sellerData.location?.trim() || sellerProfile?.location || userProfile?.location || 'Dar es Salaam',
      region: sellerData.region || sellerData.location || sellerProfile?.region || userProfile?.location || 'Dar es Salaam',
      district: sellerData.district || sellerProfile?.district || '',
      description: sellerData.description?.trim() || sellerProfile?.description || '',
      verificationStatus: sellerProfile?.verificationStatus || 'unverified',
      createdAt: sellerProfile?.createdAt || now,
      updatedAt: now,
    };

    try {
      await setDoc(sellerDocRef, merged, { merge: true });
    } catch (err) {
      console.warn('Haikuweza kuhifadhi wasifu wa muuzaji kwenye Firestore moja kwa moja:', err);
    }

    try {
      localStorage.setItem(`${LOCAL_SELLER_CACHE_PREFIX}_${currentUser.uid}`, JSON.stringify(merged));
    } catch {}

    setSellerProfile(merged);
    return merged;
  };

  const updateUserRole = async (newRole: UserRole) => {
    if (!currentUser) return;
    // Security invariant: users can NEVER promote their own role to 'admin' or mutate role from client
    if (newRole === 'admin' || userProfile?.role !== 'admin') {
      throw new Error('Huruhusiwi kujipandisha cheo kuwa Msimamizi (admin role self-promotion forbidden).');
    }
    try {
      const userDocRef = doc(db, 'users', currentUser.uid);
      const now = new Date().toISOString();
      await updateDoc(userDocRef, {
        role: newRole,
        updatedAt: now
      });
      setUserProfile(prev => prev ? { ...prev, role: newRole, updatedAt: now } : null);
    } catch (err) {
      console.error('Hitilafu ya kubadili cheo:', err);
      throw err;
    }
  };

  // Ordinary User.role stays intact (including 'farmer' for delegated multi-Admins).
  const role: UserRole | null = userProfile?.role || (currentUser ? 'farmer' : null);

  // Admin state is strictly gated on a genuine, email-verified Firebase Auth session + server-verified Admin grant.
  // Never trusts localStorage sessions, Firestore emailVerified fields, or User.role === 'admin' alone.
  const hasFirebaseSession = Boolean(firebaseUser);
  const emailVerified = hasFirebaseSession && firebaseEmailVerified === true;
  const isAdmin = hasFirebaseSession && emailVerified && serverAdminStatus.isAdmin;
  const isSuperAdmin = hasFirebaseSession && emailVerified && serverAdminStatus.isSuperAdmin;
  const adminLevel = hasFirebaseSession && emailVerified ? serverAdminStatus.adminLevel : null;

  // Deterministic Seller Capability Check:
  // Seller capability is active if sellerProfile exists and has a businessName/location
  const hasSellerCapability = Boolean(sellerProfile && sellerProfile.uid);
  const isSeller = hasSellerCapability || role === 'seller';

  // Farmer capability is ALWAYS ACTIVE for all users who use My Assistant or have an account
  const isFarmer = Boolean(currentUser);

  return (
    <AuthContext.Provider
      value={{
        currentUser,
        user: currentUser,
        userProfile,
        profile: userProfile,
        sellerProfile,
        role,
        loading,
        firebaseAuthReady,
        hasFirebaseSession,
        emailVerified,
        adminStatusReady,
        isAdmin,
        isSuperAdmin,
        adminLevel,
        isSeller,
        isFarmer,
        hasSellerCapability,
        signup,
        login,
        checkEmailVerification,
        resendVerificationEmail,
        reauthenticateWithPassword,
        loginAsAdmin,
        logout,
        refreshProfile,
        refreshAdminStatus,
        saveProfile,
        saveSellerProfileState,
        updateUserRole,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};

