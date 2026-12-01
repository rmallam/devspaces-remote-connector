import * as vscode from 'vscode';
import * as k8s from '@kubernetes/client-node';
import { Logger } from '../util/Logger';
import { TokenManager } from '../auth/TokenManager';
import { ClusterDiscovery } from '../auth/ClusterDiscovery';
import { OpenShiftAuthProvider } from '../auth/OpenShiftAuthProvider';
import { KubeClientFactory } from '../kubernetes/KubeClientFactory';
import { DevWorkspaceApi } from '../kubernetes/DevWorkspaceApi';
import { NamespaceApi } from '../kubernetes/NamespaceApi';
import { WorkspaceManager } from '../workspace/WorkspaceManager';
import { WorkspaceTreeProvider } from '../ui/WorkspaceTreeProvider';
import { ClusterManager } from './ClusterManager';
import { STATE_CLUSTER_DISPLAY_URL, STATE_CLUSTER_URL } from '../constants';
import { resolveDevSpacesUrl } from '../auth/devSpacesUrl';
import { KnownCluster, storedUrlNamesCluster } from '../kubernetes/knownApiUrl';

const AUTO_REFRESH_INTERVAL = 15_000; // 15 seconds

/**
 * Manages per-cluster workspace sessions: initialization, refresh, and lookup.
 */
export class ClusterSessionManager {
  private logger = Logger.getInstance();
  private workspaceManagers = new Map<string, WorkspaceManager>();
  private refreshIntervals = new Map<string, NodeJS.Timeout>();
  private isInitializing = false;
  private provisioningClusters = new Set<string>();

  constructor(
    private context: vscode.ExtensionContext,
    private tokenManager: TokenManager,
    private clusterDiscovery: ClusterDiscovery,
    private kubeClientFactory: KubeClientFactory,
    private clusterManager: ClusterManager,
    private authProvider: OpenShiftAuthProvider,
    private treeProvider: () => WorkspaceTreeProvider
  ) {}

  getManagers(): Map<string, WorkspaceManager> {
    return this.workspaceManagers;
  }

  getRefreshIntervals(): Map<string, NodeJS.Timeout> {
    return this.refreshIntervals;
  }

  /**
   * Initialize a workspace manager for a specific cluster.
   */
  async initCluster(clusterId: string, clusterUrl: string): Promise<WorkspaceManager | undefined> {
    const existing = this.workspaceManagers.get(clusterId);
    if (existing && existing.getWorkspaces().length > 0) {
      return existing;
    }

    this.cleanupStaleManager(clusterId);
    const tp = this.treeProvider();

    try {
      const accessToken = await this.getClusterToken(clusterId, clusterUrl);
      if (!accessToken) {
        tp.setClusterSignedOut(clusterId);
        return undefined;
      }

      const { apiUrl, devSpacesUrl, appsDomain } = await this.resolveClusterEndpoints(clusterId, clusterUrl);

      const kubeConfig = this.kubeClientFactory.createConfig(apiUrl, accessToken);
      const resolvedDevSpacesUrl = await this.discoverDevSpacesUrl(kubeConfig, devSpacesUrl, {
        id: clusterId,
        apiUrl,
        devSpacesUrl,
        appsDomain,
      }, clusterUrl);

      tp.setClusters(this.clusterManager.getClusters());

      const wm = this.createWorkspaceManager(kubeConfig, clusterId, resolvedDevSpacesUrl, accessToken);
      await this.initializeWorkspaces(wm, clusterId, resolvedDevSpacesUrl);

      this.workspaceManagers.set(clusterId, wm);
      this.startAutoRefresh(clusterId, wm);

      this.logger.info(`Cluster ${clusterId} initialized with ${wm.getWorkspaces().length} workspaces`);
      return wm;
    } catch (err: any) {
      const msg = err?.message ?? String(err);
      this.logger.warn(`Failed to initialize cluster ${clusterId}: ${msg}`);
      if (isAuthError(err)) {
        await this.tokenManager.deleteToken(clusterUrl);
        tp.setClusterSignedOut(clusterId);
      } else {
        tp.setClusterError(clusterId, msg);
      }
      return undefined;
    }
  }

  private cleanupStaleManager(clusterId: string): void {
    const existing = this.workspaceManagers.get(clusterId);
    if (existing) {
      existing.dispose();
      this.workspaceManagers.delete(clusterId);
      const oldInterval = this.refreshIntervals.get(clusterId);
      if (oldInterval) {
        clearInterval(oldInterval);
        this.refreshIntervals.delete(clusterId);
      }
    }
  }

  private async resolveClusterEndpoints(clusterId: string, clusterUrl: string): Promise<{ apiUrl: string; devSpacesUrl: string; appsDomain: string }> {
    const entry = this.clusterManager.getClusters().find((c) => c.id === clusterId);
    if (entry?.apiUrl) {
      return { apiUrl: entry.apiUrl, devSpacesUrl: entry.devSpacesUrl, appsDomain: entry.appsDomain };
    }
    const endpoints = await this.clusterDiscovery.discover(clusterUrl);
    return { apiUrl: endpoints.apiUrl, devSpacesUrl: endpoints.devSpacesUrl, appsDomain: endpoints.appsDomain };
  }

  private async getClusterToken(clusterId: string, clusterUrl: string): Promise<string | undefined> {
    const token = await this.tokenManager.getValidToken(clusterUrl)
      ?? await this.tokenManager.getValidToken(clusterId);
    if (token) {
      return token.accessToken;
    }
    this.logger.debug(`No token for cluster ${clusterId}, skipping`);
    return undefined;
  }

  private async discoverDevSpacesUrl(
    kubeConfig: k8s.KubeConfig,
    fallbackUrl: string,
    cluster: KnownCluster,
    clusterUrl: string,
  ): Promise<string> {
    const customApi = kubeConfig.makeApiClient(k8s.CustomObjectsApi);
    const chosen = await resolveDevSpacesUrl(
      customApi,
      fallbackUrl,
      (message) => this.logger.debug(message),
    );
    this.logger.info(`Dev Spaces URL from ${chosen.source}: ${chosen.url}`);
    if (cluster.id && cluster.apiUrl !== undefined && cluster.appsDomain !== undefined) {
      await this.clusterManager.updateCluster(cluster.id, {
        apiUrl: cluster.apiUrl,
        devSpacesUrl: chosen.url,
        appsDomain: cluster.appsDomain,
      });
    }
    const activeUrl = this.context.globalState.get<string>(STATE_CLUSTER_URL);
    if (chosen.source !== 'fallback' && storedUrlNamesCluster(activeUrl, cluster, [clusterUrl, fallbackUrl])) {
      await this.context.globalState.update(STATE_CLUSTER_URL, chosen.url);
      await this.context.globalState.update(STATE_CLUSTER_DISPLAY_URL, chosen.url);
    }
    return chosen.url;
  }

  private createWorkspaceManager(kubeConfig: k8s.KubeConfig, clusterId: string, devSpacesUrl: string, accessToken: string): WorkspaceManager {
    const coreApi = kubeConfig.makeApiClient(k8s.CoreV1Api);
    const customApi = kubeConfig.makeApiClient(k8s.CustomObjectsApi);
    const devWorkspaceApi = new DevWorkspaceApi(customApi, clusterId);
    const namespaceApi = new NamespaceApi(coreApi, customApi, devSpacesUrl, accessToken);
    const wm = new WorkspaceManager(devWorkspaceApi, namespaceApi);
    this.context.subscriptions.push(wm);
    return wm;
  }

  private async initializeWorkspaces(wm: WorkspaceManager, clusterId: string, devSpacesUrl: string): Promise<void> {
    const tp = this.treeProvider();
    wm.onDidChangeWorkspaces(() => {
      if (!this.isInitializing) {
        tp.setWorkspaces(clusterId, wm.getWorkspaces());
      }
    });

    const tokenData = await this.tokenManager.getValidToken(devSpacesUrl)
      ?? await this.tokenManager.getValidToken(clusterId);
    const username = tokenData?.username;
    if (username) {
      await wm.initialize(username);
      if (!wm.getNamespace()) {
        tp.setWorkspaces(clusterId, []);
        void this.triggerNamespaceProvisioning(username, devSpacesUrl, wm, clusterId, tp);
      } else {
        await this.clusterManager.updateClusterNamespace(clusterId, wm.getNamespace()!, username);
        tp.setWorkspaces(clusterId, wm.getWorkspaces());
      }
    } else {
      // Token had no username metadata; avoid leaving the cluster stuck on loading...
      tp.setClusterSignedOut(clusterId);
    }
  }

  /**
   * Prompt user to open dashboard to trigger namespace provisioning.
   * Runs in background — does not block cluster initialization.
   */
  private async triggerNamespaceProvisioning(
    username: string,
    devSpacesUrl: string,
    wm: WorkspaceManager,
    clusterId: string,
    tp: WorkspaceTreeProvider
  ): Promise<void> {
    this.logger.info(`No namespace for ${username} — prompting to open dashboard`);

    this.provisioningClusters.add(clusterId);

    const clusterEntry = this.clusterManager.getClusters().find((c) => c.id === clusterId);
    const clusterName = clusterEntry?.displayName ?? clusterId;

    const action = await vscode.window.showInformationMessage(
      `Your Dev Spaces environment on "${clusterName}" needs to be initialized. This requires a one-time visit to the dashboard.\n\nAfter the dashboard loads, close the browser tab and return to the IDE.`,
      { modal: true },
      'Open Dashboard'
    );

    if (action !== 'Open Dashboard') {
      this.provisioningClusters.delete(clusterId);
      return;
    }

    await vscode.env.openExternal(vscode.Uri.parse(`${devSpacesUrl}/dashboard/`));

    // Poll for namespace with a progress notification
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Initializing "${clusterName}"`, cancellable: false },
      async (progress) => {
        progress.report({ message: 'Waiting for namespace provisioning...' });
        for (let i = 0; i < 24; i++) {
          await new Promise((r) => setTimeout(r, 5000));
          await wm.initialize(username);
          if (wm.getNamespace()) {
            this.provisioningClusters.delete(clusterId);
            tp.setWorkspaces(clusterId, wm.getWorkspaces());
            vscode.window.showInformationMessage(`✅ Dev Spaces environment on "${clusterName}" is ready!`);
            return;
          }
          progress.report({ message: `Waiting for namespace provisioning... (${(i + 1) * 5}s)` });
        }
        this.provisioningClusters.delete(clusterId);
        vscode.window.showWarningMessage(`Namespace provisioning on "${clusterName}" timed out. Try refreshing.`);
      }
    );
  }

  /**
   * Perform namespace readiness check for first-time users.
   */
  /**
   * Start auto-refresh for a cluster's workspace list.
   */
  private startAutoRefresh(clusterId: string, wm: WorkspaceManager): void {
    if (this.refreshIntervals.has(clusterId)) { return; }

    const interval = setInterval(async () => {
      try {
        await wm.refresh();
      } catch (err: any) {
        if (isAuthError(err)) {
          const cluster = this.clusterManager.getClusters().find((c) => c.id === clusterId);
          const clusterLabel = cluster?.displayName ?? clusterId;
          this.logger.warn(`Token expired for cluster ${clusterLabel}, marking signed out and prompting re-auth`);
          clearInterval(interval);
          this.refreshIntervals.delete(clusterId);
          this.cleanupStaleManager(clusterId);
          if (cluster) {
            await this.tokenManager.deleteToken(cluster.devSpacesUrl);
          }
          this.treeProvider().setClusterSignedOut(clusterId);

          const action = await vscode.window.showWarningMessage(
            `Your Dev Spaces session for "${clusterLabel}" has expired. Sign in again to continue.`,
            'Sign In'
          );
          if (action === 'Sign In') {
            if (cluster) {
              vscode.commands.executeCommand('devspaces.signInCluster', { cluster });
            } else {
              vscode.commands.executeCommand('devspaces.signIn');
            }
          }
        }
      }
    }, AUTO_REFRESH_INTERVAL);
    this.refreshIntervals.set(clusterId, interval);
  }

  /**
   * Load workspaces for all registered clusters.
   */
  async loadAllClusters(): Promise<void> {
    // Set initializing state before anything loads
    this.isInitializing = true;

    const tp = this.treeProvider();
    const clusters = this.clusterManager.getClusters();
    tp.setClusters(clusters);

    // Migrate existing cluster URL if needed
    const existingUrl = this.authProvider.getStoredClusterUrl();
    if (existingUrl && clusters.length === 0) {
      await this.clusterManager.addCluster(existingUrl, this.authProvider.getEndpoints());
      tp.setClusters(this.clusterManager.getClusters());
    }

    const allClusters = this.clusterManager.getClusters();
    await Promise.allSettled(
      allClusters.map((c) => this.initCluster(c.id, c.devSpacesUrl))
    );

    // Clear initializing state so the UI is usable immediately
    this.isInitializing = false;

    // Run readiness check in the background (non-blocking)
    // Note: first-time user provisioning is handled per-cluster in initCluster
  }

  /**
   * Find the workspace manager that owns a specific workspace.
   */
  getManagerForWorkspace(workspace: { clusterId?: string; namespace: string; name: string }): WorkspaceManager | undefined {
    // Direct lookup by clusterId (preferred)
    if (workspace.clusterId) {
      return this.workspaceManagers.get(workspace.clusterId);
    }
    // Fallback: search by namespace/name
    for (const wm of this.workspaceManagers.values()) {
      if (wm.getWorkspaces().some((ws) => ws.namespace === workspace.namespace && ws.name === workspace.name)) {
        return wm;
      }
    }
    return undefined;
  }

  /**
   * Get a workspace manager, prompting user to pick a cluster if multiple.
   */
  async ensureWorkspaceManager(): Promise<WorkspaceManager> {
    const clusters = this.clusterManager.getClusters();
    if (clusters.length === 0) {
      throw new Error('No cluster configured. Use "Add Cluster" first.');
    }

    let targetCluster = clusters[0];
    if (clusters.length > 1) {
      const picked = await vscode.window.showQuickPick(
        clusters.map((c) => ({ label: c.displayName, detail: c.devSpacesUrl, cluster: c })),
        { placeHolder: 'Select a cluster' }
      );
      if (!picked) {
        throw new Error('No cluster selected');
      }
      targetCluster = picked.cluster;
    }

    let wm = this.workspaceManagers.get(targetCluster.id);
    if (!wm) {
      wm = await this.initCluster(targetCluster.id, targetCluster.devSpacesUrl);
      if (!wm) {
        throw new Error(`Failed to connect to ${targetCluster.displayName}. Please sign in.`);
      }
    }
    return wm;
  }

  /**
   * Clean up all intervals.
   */
  disposeIntervals(): void {
    for (const interval of this.refreshIntervals.values()) {
      clearInterval(interval);
    }
    this.refreshIntervals.clear();
  }
}

function isAuthError(err: any): boolean {
  const status = err?.statusCode ?? err?.response?.statusCode ?? err?.body?.code;
  if (status === 401 || status === 403) {
    return true;
  }
  const msg = err?.message ?? String(err ?? '');
  return (
    msg.includes('401') ||
    msg.includes('403') ||
    msg.includes('Unauthorized') ||
    msg.includes('Forbidden')
  );
}
