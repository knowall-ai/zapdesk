'use client';

import { Component, type ErrorInfo, type ReactNode } from 'react';

interface ErrorBoundaryProps {
  children: ReactNode;
  /** Shown in place of the children once they have thrown. */
  fallback: ReactNode;
  /**
   * Try the children again when this changes, e.g. the data they render: a
   * refresh with good data should not stay stuck on the fallback.
   */
  resetKey?: unknown;
  /** For the log line, so the console says which part of the page failed. */
  label?: string;
}

interface ErrorBoundaryState {
  hasError: boolean;
}

/**
 * Keeps one failing part of a page from taking the whole page with it.
 *
 * Without one, any error thrown while rendering replaces the entire route
 * with Next.js's "Application error: a client-side exception has occurred",
 * with no navigation to get away from it. On the Kanban board that meant one
 * bad card blanked every group (#792). A class, because React offers error
 * boundaries only as class components.
 */
export default class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): ErrorBoundaryState {
    return { hasError: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error(
      `[ErrorBoundary]${this.props.label ? ` ${this.props.label}:` : ''}`,
      error,
      info.componentStack
    );
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false });
    }
  }

  render(): ReactNode {
    return this.state.hasError ? this.props.fallback : this.props.children;
  }
}
