'use client';

import { useEffect } from 'react';
import { useSession } from 'next-auth/react';
import { useRouter } from 'next/navigation';
import { Github } from 'lucide-react';
import { loginHref } from '@/lib/login-redirect';
import { MainLayout } from '@/components/layout';
import { LoadingSpinner } from '@/components/common';
import { useOrganization } from '@/components/providers/OrganizationProvider';
import GitHubSettings from '@/components/settings/GitHubSettings';

/** Settings → GitHub: connect GitHub and choose which repositories show in ZapDesk. */
export default function SettingsPage() {
  const { data: session, status } = useSession();
  const router = useRouter();
  const { selectedOrganization } = useOrganization();

  useEffect(() => {
    if (status === 'unauthenticated') router.push(loginHref());
  }, [status, router]);

  if (status === 'loading') {
    return (
      <MainLayout>
        <div className="flex h-full items-center justify-center">
          <LoadingSpinner size="lg" />
        </div>
      </MainLayout>
    );
  }

  if (!session) return null;

  return (
    <MainLayout>
      <div className="p-6">
        <div className="mb-6">
          <div className="flex items-center gap-3">
            <Github size={28} style={{ color: 'var(--color-brand)' }} />
            <h1 className="text-2xl font-bold" style={{ color: 'var(--text-primary)' }}>
              GitHub settings
            </h1>
          </div>
          <p className="mt-2" style={{ color: 'var(--text-secondary)' }}>
            Connect GitHub, choose an organisation, and pick which repositories show in ZapDesk.
          </p>
        </div>

        {selectedOrganization?.accountName ? (
          // Keyed by organization: switching starts the page afresh, so nothing
          // loaded or ticked for one organization can be saved into another
          <GitHubSettings
            key={selectedOrganization.accountName}
            org={selectedOrganization.accountName}
          />
        ) : (
          <p style={{ color: 'var(--text-secondary)' }}>Choose an organisation at the top first.</p>
        )}
      </div>
    </MainLayout>
  );
}
