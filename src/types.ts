export type UserRole = 'super_admin' | 'developer' | 'viewer';

export interface User {
  id: string;
  email: string;
  name: string;
  role: UserRole;
  status: 'active' | 'suspended';
  email_verified: boolean;
  created_at?: string;
}

export interface DependencyCheck {
  name: string;
  available: boolean;
  version?: string;
  detail: string;
}

export interface HostTelemetry {
  hostname: string;
  platform: string;
  arch: string;
  uptimeSeconds: number;
  cpuCores: number;
  loadAvg1m: number;
  loadAvg5m: number;
  loadAvg15m: number;
  memoryTotalBytes: number;
  memoryFreeBytes: number;
  memoryUsedBytes: number;
  memoryUsedPercent: number;
  diskTotalBytes: number | null;
  diskFreeBytes: number | null;
  diskUsedBytes: number | null;
  diskUsedPercent: number | null;
}

export interface WorkerHeartbeat {
  worker_id: string;
  mode: string;
  pid: number;
  hostname: string;
  docker_available: boolean | number;
  redis_connected: boolean | number;
  last_seen_at: string;
}

export interface SetupGuideItem {
  dependency: string;
  status: 'ready' | 'local_fallback' | 'disabled';
  summary: string;
  instructions: string[];
}

export type AuthStateStatus =
  | 'checking'
  | 'authenticated'
  | 'unauthenticated'
  | 'session_expired'
  | 'verification_failed';

export interface GitHubConnectionInfo {
  github_user_id?: string;
  github_username: string;
  avatar_url: string | null;
  scopes: string | null;
  connected_at: string;
}

export interface GitHubInstallationInfo {
  installation_id: string;
  account_id: string;
  account_login: string;
  account_type: 'User' | 'Organization' | string;
  account_avatar_url: string | null;
  repository_selection: 'all' | 'selected' | string;
  status: 'active' | 'suspended' | 'removed' | string;
  suspended_at?: string | null;
  updated_at?: string;
}

export interface GitHubStatusResponse {
  mode: 'github_app' | 'oauth_app' | 'unconfigured';
  configured: boolean;
  oauthConfigured: boolean;
  appSlug?: string | null;
  missingVars?: string[];
  homepageUrl?: string;
  callbackUrl: string;
  setupUrl?: string;
  webhookUrl?: string;
  connected: boolean;
  connection: GitHubConnectionInfo | null;
  installations?: GitHubInstallationInfo[];
}

export interface GitHubRepo {
  id: number;
  full_name: string;
  name: string;
  description?: string;
  private: boolean;
  html_url?: string;
  clone_url?: string;
  default_branch: string;
  language: string | null;
  stargazers_count?: number;
  forks_count?: number;
  open_issues_count?: number;
  size?: number;
  updated_at?: string;
  pushed_at?: string;
  owner_login?: string;
  owner_avatar_url?: string | null;
  installation_id?: string | null;
  account_login?: string;
  account_type?: string;
}

export interface GitHubInspectResult {
  detectedFramework: string;
  runtimeType: 'nodejs' | 'react' | 'nextjs' | 'python' | 'static' | 'dockerfile';
  hasDockerfile: boolean;
  hasPackageJson: boolean;
  hasRequirementsTxt: boolean;
  suggestedBuildCommand: string;
  suggestedStartCommand: string;
  suggestedPort: number;
}

export interface InfraStatus {
  localDevelopmentMode: boolean;
  secrets?: {
    sessionSecretSource: 'env' | 'persisted_local' | 'auto_generated';
    encryptionSecretSource: 'env' | 'persisted_local' | 'auto_generated';
  };
  database: {
    mode: string;
    postgresConnected: boolean;
    detail: string;
  };
  docker: DependencyCheck;
  redis: DependencyCheck;
  git: DependencyCheck;
  certbot: DependencyCheck;
  githubOAuth: DependencyCheck;
  smtp: DependencyCheck;
  workers: WorkerHeartbeat[];
  missingDependencies: string[];
  setupGuides?: SetupGuideItem[];
  hostTelemetry: HostTelemetry;
}

export interface ContainerStat {
  containerId: string;
  name: string;
  cpuPercent: string;
  memUsage: string;
  memPercent: string;
  netIO: string;
  blockIO: string;
  status: string;
}

export interface Project {
  id: string;
  user_id: string;
  owner_email?: string;
  name: string;
  slug: string;
  description: string;
  environment: 'production' | 'staging' | 'development';
  service_count?: number;
  database_count?: number;
  created_at: string;
  updated_at: string;
}

export type RuntimeType = 'nodejs' | 'react' | 'nextjs' | 'python' | 'static' | 'dockerfile';
export type ServiceStatus = 'idle' | 'queued' | 'building' | 'running' | 'stopped' | 'failed';

export interface Service {
  id: string;
  project_id: string;
  project_name?: string;
  owner_email?: string;
  name: string;
  runtime_type: RuntimeType;
  source_type?: 'git' | 'zip' | string;
  zip_upload_id?: string | null;
  root_directory?: string | null;
  detected_framework?: string | null;
  repo_url: string;
  repo_full_name: string;
  branch: string;
  auto_deploy: boolean | number;
  dockerfile_path: string;
  build_command: string;
  start_command: string;
  port: number;
  host_port: number | null;
  container_id: string | null;
  container_name: string | null;
  service_url: string | null;
  status: ServiceStatus;
  last_error: string | null;
  cpu_limit: string;
  memory_limit_mb: number;
  created_at: string;
  updated_at: string;
}

export interface Deployment {
  id: string;
  service_id: string;
  service_name?: string;
  project_name?: string;
  project_id?: string;
  runtime_type?: RuntimeType;
  detected_framework?: string | null;
  live_service_url?: string | null;
  trigger_type: string;
  source_type?: 'git' | 'zip' | string;
  source_label?: string | null;
  resolved_source_type?: 'git' | 'zip' | string;
  resolved_source_label?: string | null;
  build_status?: 'queued' | 'building' | 'succeeded' | 'failed' | string;
  commit_sha: string | null;
  status: 'queued' | 'building' | 'running' | 'failed' | 'stopped';
  container_id: string | null;
  service_url: string | null;
  build_logs: string;
  error_message: string | null;
  started_at: string | null;
  finished_at: string | null;
  created_at: string;
}

export interface ZipUploadRecord {
  id: string;
  user_id: string;
  original_filename: string;
  archive_size_bytes: number;
  archive_sha256: string;
  root_subdir: string;
  file_count: number;
  uncompressed_size_bytes: number;
  detected_framework: string;
  detected_runtime: RuntimeType;
  detected_files: string[];
  suggested_build_command: string;
  suggested_start_command: string;
  suggested_port: number;
  storage_mode?: 's3_multipart' | 'local_chunked' | string;
  s3_bucket?: string | null;
  s3_key?: string | null;
  status: 'extracted' | 'configured' | 'failed';
  error_message: string | null;
  service_id: string | null;
  created_at: string;
}

export interface ZipUploadCapabilities {
  storageMode: 's3_multipart' | 'local_chunked';
  objectStorageConfigured: boolean;
  providerLabel: string;
  chunkSizeBytes: number;
  maxApplicationLimitBytes: number | null;
  disk: {
    totalDiskBytes: number | null;
    freeDiskBytes: number | null;
    usableDiskBytes: number | null;
    reserveBytes: number;
  };
  incompleteUploadTtlHours: number;
  notes: string[];
}

export interface UploadSessionRecord {
  id: string;
  user_id: string;
  original_filename: string;
  total_size_bytes: number;
  chunk_size_bytes: number;
  total_parts: number;
  storage_mode: 's3_multipart' | 'local_chunked';
  status: 'active' | 'assembling' | 'completed' | 'aborted' | 'expired' | 'failed';
  zip_upload_id: string | null;
  error_message: string | null;
  expires_at: string;
  created_at: string;
  updated_at: string;
  uploaded_parts: number[];
  uploaded_bytes: number;
}

export interface ZipInspection {
  rootSubdir: string;
  detectedFramework: string;
  runtimeType: RuntimeType;
  detectedFiles: string[];
  hasPackageJson: boolean;
  hasPackageLock: boolean;
  hasRequirementsTxt: boolean;
  hasDockerfile: boolean;
  hasIndexHtml?: boolean;
  frontendDetected?: boolean;
  backendDetected?: boolean;
  projectStructureValid?: boolean;
  validationErrors?: string[];
  suggestedBuildCommand: string;
  suggestedStartCommand: string;
  suggestedPort: number;
  instructions: string[];
  subdirectories: string[];
}

export interface ServiceReachabilityResult {
  reachable: boolean;
  statusCode: number | null;
  latencyMs: number | null;
  checkedUrl: string | null;
  detail: string;
}

export interface EnvVar {
  id: string;
  key: string;
  value: string;
  is_secret: boolean;
  updated_at: string;
}

export interface ManagedDatabase {
  id: string;
  project_id: string;
  project_name?: string;
  name: string;
  engine: string;
  host: string;
  port: number;
  db_name: string;
  db_user: string;
  container_id: string | null;
  container_name: string | null;
  status: 'provisioning' | 'running' | 'stopped' | 'error' | 'unavailable';
  last_error: string | null;
  created_at: string;
}

export interface DatabaseBackup {
  id: string;
  database_id: string;
  filename: string;
  size_bytes: number;
  status: 'pending' | 'completed' | 'failed';
  created_at: string;
}

export interface CustomDomain {
  id: string;
  service_id: string;
  service_name?: string;
  project_name?: string;
  domain_name: string;
  dns_verified: boolean | number;
  verification_token: string;
  ssl_status: 'pending' | 'active' | 'failed' | 'unsupported';
  ssl_provider: string;
  last_checked_at: string | null;
  created_at: string;
}

export interface AuditLog {
  id: string;
  user_id: string | null;
  user_email: string;
  action: string;
  resource_type: string;
  resource_id: string | null;
  details_json: string;
  ip_address: string;
  created_at: string;
}

export interface AiAppliedAction {
  tool: string;
  category: 'inspect' | 'fix';
  serviceId?: string;
  summary: string;
  ok: boolean;
  detail?: string;
  timestamp: string;
}

export interface AiChatMessage {
  id: string;
  serviceId: string | null;
  projectId: string | null;
  role: 'user' | 'assistant';
  content: string;
  actions: AiAppliedAction[];
  model?: string;
  createdAt: string;
}
