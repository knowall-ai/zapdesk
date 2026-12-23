'use client';

import { useState } from 'react';

interface AvatarProps {
  /**
   * Optional at runtime even where the type says string: a person read from
   * DevOps or GitHub can arrive without a display name, and reading `.length`
   * of it took the whole Kanban board down with it (#792).
   */
  name?: string | null;
  image?: string;
  size?: 'sm' | 'md' | 'lg';
  className?: string;
}

const sizeClasses = {
  sm: 'w-6 h-6 text-xs',
  md: 'w-8 h-8 text-sm',
  lg: 'w-10 h-10 text-base',
};

function getInitials(name: string): string {
  return (
    name
      .split(' ')
      .map((part) => part[0])
      .join('')
      .toUpperCase()
      .slice(0, 2) || '?'
  );
}

function getColorFromName(name: string): string {
  const colors = [
    '#ef4444',
    '#f97316',
    '#f59e0b',
    '#84cc16',
    '#16a34a',
    '#14b8a6',
    '#06b6d4',
    '#3b82f6',
    '#6366f1',
    '#8b5cf6',
    '#a855f7',
    '#ec4899',
  ];

  let hash = 0;
  for (let i = 0; i < name.length; i++) {
    hash = name.charCodeAt(i) + ((hash << 5) - hash);
  }

  return colors[Math.abs(hash) % colors.length];
}

export default function Avatar({ name: rawName, image, size = 'md', className = '' }: AvatarProps) {
  const [imageError, setImageError] = useState(false);
  const name = typeof rawName === 'string' ? rawName : '';

  // Show initials fallback if no image or image failed to load
  if (!image || imageError) {
    return (
      <div
        className={`${sizeClasses[size]} flex items-center justify-center rounded-full font-medium text-white ${className}`}
        style={{ backgroundColor: getColorFromName(name) }}
      >
        {getInitials(name)}
      </div>
    );
  }

  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={image}
      alt={name}
      className={`${sizeClasses[size]} rounded-full object-cover ${className}`}
      onError={() => setImageError(true)}
    />
  );
}
