import {
  getSettings,
  getUser,
  handleAuthCallback,
  login,
  logout,
  onAuthChange,
  refreshSession as refreshIdentitySession,
  requestPasswordRecovery,
  signup,
  updateUser
} from "@netlify/identity";

export async function initialize() {
  const callback = await handleAuthCallback();
  const [settings, user] = await Promise.all([getSettings(), getUser()]);
  return { callback, settings, user };
}

export const identity = {
  getUser,
  login,
  logout,
  onAuthChange,
  refreshSession: refreshIdentitySession,
  requestPasswordRecovery,
  signup,
  updateUser
};
