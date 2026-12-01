import { WorkspaceTreeProvider } from './WorkspaceTreeProvider';
import { ClusterEntry } from '../cluster/ClusterManager';

describe('WorkspaceTreeProvider', () => {
  const clusterA: ClusterEntry = {
    id: 'cluster-a',
    apiUrl: 'https://api.cluster-a.example.com:6443',
    devSpacesUrl: 'https://devspaces.cluster-a.example.com',
    appsDomain: 'apps.cluster-a.example.com',
    displayName: 'devspaces.cluster-a.example.com',
  };

  it('shows signed-out state instead of spinning on loading when marked signed out', () => {
    const provider = new WorkspaceTreeProvider();
    provider.setClusters([clusterA]);
    provider.setClusterSignedOut(clusterA.id);

    const items = provider.getChildren();
    expect(items).toHaveLength(1);
    expect(items[0].description).toBe('signed out — click to sign in');
    expect(items[0].contextValue).toBe('cluster-signed-out');
  });

  it('shows error state instead of spinning on loading when initialization fails', () => {
    const provider = new WorkspaceTreeProvider();
    provider.setClusters([clusterA]);
    provider.setClusterError(clusterA.id, 'ETIMEDOUT');

    const items = provider.getChildren();
    expect(items).toHaveLength(1);
    expect(items[0].description).toBe('unavailable — click to retry');
    expect(items[0].contextValue).toBe('cluster-error');
  });

  it('clears signed-out and error states when workspaces load', () => {
    const provider = new WorkspaceTreeProvider();
    provider.setClusters([clusterA]);
    provider.setClusterError(clusterA.id, 'ETIMEDOUT');
    provider.setWorkspaces(clusterA.id, []);

    const items = provider.getChildren();
    expect(items).toHaveLength(1);
    expect(items[0].description).toBe('0 workspaces');
    expect(items[0].contextValue).toBe('cluster');
  });
});
