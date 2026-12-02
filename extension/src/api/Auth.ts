import * as vscode from 'vscode';
import { ApiClient } from './ApiClient';
import { existsSync, unlinkSync } from 'fs';
import * as path from 'path';
import { Paths } from '../utils/Paths';

const TOKEN_KEY = 'scrumby_clone_jwt';

export class Auth {
  private readonly changeEmitter = new vscode.EventEmitter<void>();
  public readonly onDidChange = this.changeEmitter.event;
  private expiryTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private secretStorage: vscode.SecretStorage,
    private apiClient: ApiClient
  ) {}

  /**
   * Retrieves the stored JWT token.
   */
  public async getToken(): Promise<string | undefined> {
    return await this.secretStorage.get(TOKEN_KEY);
  }

  /**
   * Saves the JWT token and configures the API client to use it.
   */
  public async setToken(token: string): Promise<void> {
    const session = this.readSession(token);
    if (!session) {
      throw new Error('Invalid or expired session. Please log in again.');
    }
    await this.secretStorage.store(TOKEN_KEY, token);
    this.apiClient.setToken(token);
    await this.updateContext(session);
  }

  /**
   * Clears the stored JWT token and removes it from the API client.
   */
  public async clearToken(): Promise<void> {
    await this.secretStorage.delete(TOKEN_KEY);
    this.apiClient.setToken(undefined);
    await this.updateContext(undefined);
  }

  /**
   * Initializes the Auth state on extension activation.
   */
  public async init(): Promise<void> {
    const resetMarker = path.join(Paths.getBaseDir(), '.reset-auth');
    if (existsSync(resetMarker)) {
      await this.clearToken();
      unlinkSync(resetMarker);
      return;
    }
    const token = await this.getToken();
    const session = token ? this.readSession(token) : undefined;
    if (session) {
      this.apiClient.setToken(token);
      await this.updateContext(session);
    } else {
      await this.clearToken();
    }
  }

  /**
   * Checks if the user is currently logged in.
   */
  public async isLoggedIn(): Promise<boolean> {
    const token = await this.getToken();
    return !!(token && this.readSession(token));
  }

  // These claims control UI visibility; the backend still verifies authorization.
  private readSession(token: string): { role: string; exp: number } | undefined {
    try {
      const parts = token.split('.');
      if (parts.length !== 3) return undefined;
      const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
      if (typeof claims.role !== 'string' || !Number.isFinite(claims.exp) || claims.exp * 1000 <= Date.now()) {
        return undefined;
      }
      return { role: claims.role, exp: claims.exp };
    } catch {
      return undefined;
    }
  }

  private async updateContext(session: { role: string; exp: number } | undefined): Promise<void> {
    if (this.expiryTimer) clearTimeout(this.expiryTimer);
    // Clear the role first so switching accounts cannot expose the previous role's views.
    await vscode.commands.executeCommand('setContext', 'scrim.userRole', undefined);
    await vscode.commands.executeCommand('setContext', 'scrim.isLoggedIn', !!session);
    await vscode.commands.executeCommand('setContext', 'scrim.userRole', session?.role);
    if (session) {
      this.expiryTimer = setTimeout(() => {
        void this.init().catch(error => console.error('[Scrumby] Failed to refresh session:', error));
      }, Math.min(Math.max(session.exp * 1000 - Date.now(), 1), 2 ** 31 - 1));
    }
    this.changeEmitter.fire();
  }

  public dispose(): void {
    if (this.expiryTimer) clearTimeout(this.expiryTimer);
    this.changeEmitter.dispose();
  }
}
