import { Navigate } from 'react-router';

// Account security belongs to the mail host. Do not offer simulated 2FA controls.
export default function SecurityPage() {
  return <Navigate to="/settings/privacy" replace />;
}
