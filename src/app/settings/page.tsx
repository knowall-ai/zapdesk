import { redirect } from 'next/navigation';

/** The settings page (preferences and GitHub) lives at /setting. */
export default function SettingsRedirect() {
  redirect('/setting');
}
