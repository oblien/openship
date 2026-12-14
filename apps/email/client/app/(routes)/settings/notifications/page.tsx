import { Navigate } from 'react-router';

// Keep old bookmarks usable. Webmail has no notification preference API.
export default function NotificationsPage() {
  return <Navigate to="/settings/general" replace />;
}
