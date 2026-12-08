import { redirect } from 'next/navigation';

/** The GitHub settings page lives at /setting. */
export default function SettingsRedirect() {
  redirect('/setting');
}
