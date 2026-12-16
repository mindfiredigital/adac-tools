import {
  COMPACT_CONTAINER_BOX,
  DEFAULT_CONTAINER_BOX,
  DEFAULT_ICON_SIZE,
} from './layout-defaults.js';
import {
  VPC_BOUND_TYPES,
  type AdacConfig,
} from '@mindfiredigital/adac-validator';
/* eslint-disable @typescript-eslint/no-explicit-any */
import { ElkNode, ElkEdge } from './types.js';
import {
  applyDeclarativeLayout,
  collectVisuals,
  layoutConnection,
  rootElkOptions,
} from './declarative-layout.js';
import {
  computeLeafBoxGeometry,
  formatElkPadding,
  describeAppliedDefaults,
  normalizeLayoutOptions,
  resolveLayoutDefaults,
  type LayoutDefaults,
  type Warn,
} from './layout-properties.js';
import {
  loadIconSets,
  neededIconProviders,
  normalizeKey,
  resolveProviderAssetPath,
} from './icon-packages.js';

type AdacService =
  AdacConfig['infrastructure']['clouds'][number]['services'][number];
type AdacApplication = NonNullable<AdacConfig['applications']>[number];
type AdacCloud = AdacConfig['infrastructure']['clouds'][number];

// ── Shared ELK layout option presets ────────────────────────────────────────
// Increased and symmetric so labels at the top of containers have breathing
// room and nested groups don't visually crowd each other.
const CONTAINER_PADDING = formatElkPadding(DEFAULT_CONTAINER_BOX);
const COMPACT_CONTAINER_PADDING = formatElkPadding(COMPACT_CONTAINER_BOX);

// Container nodes interpret their `width`/`height` as MINIMUMS thanks to
// the MINIMUM_SIZE constraint, and grow to fit their label + children.
const CONTAINER_LAYOUT_OPTIONS: Record<string, string> = {
  'elk.padding': CONTAINER_PADDING,
  'elk.spacing.nodeNode': '50',
  'elk.nodeSize.constraints': 'NODE_LABELS MINIMUM_SIZE',
};

// Leaf nodes (services, apps, implicit external nodes). Lets ELK enlarge a
// node when its label is wider than the icon, instead of clipping the text.
const LEAF_NODE_LAYOUT_OPTIONS: Record<string, string> = {
  'elk.nodeSize.constraints': 'NODE_LABELS MINIMUM_SIZE',
};

export type ElkEdgeRoutingMode = 'ORTHOGONAL' | 'POLYLINE' | 'SPLINES';

export interface BuildElkGraphOptions {
  edgeRoutingMode?: ElkEdgeRoutingMode;
  /** Receives deprecation and other non-fatal layout warnings. */
  onWarning?: Warn;
  /**
   * The declarative ELK look (the default): icon-sized nodes, and containers
   * without a parent kept as top-level boundaries. Other engines pass `false`
   * to keep label-wide cards and the shared-infrastructure group.
   */
  declarativeStyle?: boolean;
  /**
   * Replaces the default profile (`v1`) for files that do not pick one with
   * `layoutOptions.defaults`; used to trial profiles. Explicit values, and an
   * explicit `layoutOptions.defaults`, always win. Ignored off elk.
   */
  layoutDefaults?: LayoutDefaults;
  /** Receives one line naming the defaults applied, when any were. */
  onDebug?: (message: string) => void;
}

const DEFAULT_EDGE_ROUTING_MODE: ElkEdgeRoutingMode = 'ORTHOGONAL';

// Approximate SVG label metrics for the current node font. Wider fonts or
// localized labels may need larger values, or configurable metrics per theme.
const NODE_LABEL_CHAR_WIDTH = 6.5;
const NODE_LABEL_HORIZONTAL_PADDING = 40;

// Service/app types that should be pinned to the FIRST layer so the diagram
// reads "user → cloud" left-to-right (or top-to-bottom).
const ENTRY_NODE_TYPES = new Set([
  'user',
  'client',
  'internet',
  'browser',
  'mobile',
  'frontend',
]);

// Storage/database service types that belong on the LAST layer so data
// stores naturally appear after the compute that talks to them.
const STORAGE_SERVICE_TYPES = new Set([
  // AWS
  'rds',
  's3',
  'dynamodb',
  'redshift',
  'aurora',
  'documentdb',
  'elasticache',
  'efs',
  // GCP
  'cloud-sql',
  'cloudsql',
  'bigquery',
  'firestore',
  'cloud-storage',
  'cloud-spanner',
  'bigtable',
  'memorystore',
  'alloydb',
  'persistent-disk',
  // Azure
  'cosmos-db',
  'sql-database',
  'storage-account',
  'blob-storage',
  // Generic
  'database',
  'db',
  'storage',
]);

function selectDefaultVpcId(
  subnetToVpcMap: Map<string, string>
): string | undefined {
  if (subnetToVpcMap.size === 0) return undefined;

  const subnetCounts = new Map<string, number>();
  for (const vpcId of subnetToVpcMap.values()) {
    subnetCounts.set(vpcId, (subnetCounts.get(vpcId) || 0) + 1);
  }

  return Array.from(subnetCounts.entries()).sort(
    ([aId, aCount], [bId, bCount]) => bCount - aCount || aId.localeCompare(bId)
  )[0]?.[0];
}

// AWS Colors matching AWS Diagrams
const STYLES = {
  vpc: { type: 'container', style: 'vpc', cssClass: 'aws-vpc' },
  az: { type: 'container', style: 'az', cssClass: 'aws-az' },
  subnet: { type: 'container', style: 'subnet', cssClass: 'aws-subnet' },
  publicSubnet: {
    type: 'container',
    style: 'subnet-public',
    cssClass: 'aws-subnet-public',
  },
  privateSubnet: {
    type: 'container',
    style: 'subnet-private',
    cssClass: 'aws-subnet-private',
  },
  compute: {
    type: 'container',
    style: 'compute-cluster',
    cssClass: 'aws-compute-cluster',
  },
  service: { type: 'node', style: 'service' },
  app: { type: 'node', style: 'app' },
};

// GCP Container Styles — uses Google Cloud color palette
const GCP_STYLES = {
  // GCP VPC Network (blue border, dotted)
  vpc: { type: 'container', style: 'gcp-vpc', cssClass: 'gcp-vpc' },
  // GCP Region container (teal/green border)
  region: { type: 'container', style: 'gcp-region', cssClass: 'gcp-region' },
  // GCP Zone (lighter blue)
  zone: { type: 'container', style: 'gcp-zone', cssClass: 'gcp-zone' },
  // GCP Subnetwork
  subnet: { type: 'container', style: 'gcp-subnet', cssClass: 'gcp-subnet' },
  // GCP compute cluster (e.g. GKE)
  compute: {
    type: 'container',
    style: 'gcp-compute-cluster',
    cssClass: 'gcp-compute-cluster',
  },
  service: { type: 'node', style: 'gcp-service' },
  app: { type: 'node', style: 'app' },
};

// Azure Container Styles — uses Microsoft Azure color palette (blue)
const AZURE_STYLES = {
  // Azure VNet / Resource Group
  vpc: {
    type: 'container',
    style: 'azure-vnet',
    cssClass: 'azure-vnet azure-vpc',
  },
  // Azure Subscription
  region: {
    type: 'container',
    style: 'azure-subscription',
    cssClass: 'azure-subscription azure-rg',
  },
  // Azure Subnet
  subnet: {
    type: 'container',
    style: 'azure-subnet',
    cssClass: 'azure-subnet azure-container',
  },
  // Azure compute cluster/group
  compute: {
    type: 'container',
    style: 'azure-compute-cluster',
    cssClass: 'azure-compute-cluster',
  },
  service: { type: 'node', style: 'azure-service' },
  app: { type: 'node', style: 'app' },
};

// Manual aliases for common short codes to full AWS names (if not auto-resolved)
const ALIASES: Record<string, string> = {
  ec2: 'Amazon Elastic Compute Cloud (Amazon EC2)',
  s3: 'Amazon Simple Storage Service (Amazon S3)',
  lambda: 'AWS Lambda',
  vpc: 'Amazon Virtual Private Cloud (Amazon VPC)',
  dynamodb: 'Amazon DynamoDB',
  rds: 'Amazon Relational Database Service (Amazon RDS)',
  sqs: 'Amazon Simple Queue Service (Amazon SQS)',
  sns: 'Amazon Simple Notification Service (Amazon SNS)',
  cloudfront: 'Amazon CloudFront',
  alb: 'Application Load Balancer',
  elb: 'Elastic Load Balancing',
  apigateway: 'Amazon API Gateway',
  eks: 'Amazon Elastic Kubernetes Service (Amazon EKS)',
  ecs: 'Amazon Elastic Container Service (Amazon ECS)',
  fargate: 'AWS Fargate',
  kinesis: 'Amazon Kinesis',
  glue: 'AWS Glue',
  athena: 'Amazon Athena',
  redshift: 'Amazon Redshift',
  route53: 'Amazon Route 53',
  iam: 'AWS Identity and Access Management (IAM)',
  cloudwatch: 'Amazon CloudWatch',
  cloudtrail: 'AWS CloudTrail',
  config: 'AWS Config',
  kms: 'AWS Key Management Service (AWS KMS)',
  secretsmanager: 'AWS Secrets Manager',
  waf: 'AWS WAF',
  shield: 'AWS Shield',
  codepipeline: 'AWS CodePipeline',
  codebuild: 'AWS CodeBuild',
  codecommit: 'AWS CodeCommit',
  codedeploy: 'AWS CodeDeploy',
  cognito: 'Amazon Cognito',
  'api-gateway-rest': 'Amazon API Gateway',
  'api-gateway-http': 'Amazon API Gateway',
  eventbridge: 'Amazon EventBridge',
  'step-functions': 'AWS Step Functions',
  'kinesis-streams': 'Amazon Kinesis Data Streams',
  emr: 'Amazon EMR',
  quicksight: 'Amazon QuickSight',
  sagemaker: 'Amazon SageMaker',
  macie: 'Amazon Macie',
};

// GCP aliases: short/common names → canonical GCP icon-map keys
const GCP_ALIASES: Record<string, string> = {
  gce: 'compute-engine',
  computeengine: 'Compute Engine',
  cloudrun: 'Cloud Run',
  gke: 'Kubernetes Engine',
  googlekubernetesengine: 'Kubernetes Engine',
  kubernetes: 'Kubernetes Engine',
  cloudfunctions: 'Cloud Functions',
  appengine: 'App Engine',
  cloudsql: 'Cloud SQL',
  cloudspanner: 'Cloud Spanner',
  bigtable: 'Bigtable',
  firestore: 'Firestore',
  memorystore: 'Memorystore',
  alloydb: 'AlloyDB',
  cloudstorage: 'Cloud Storage',
  gcs: 'Cloud Storage',
  persistentdisk: 'Persistent Disk',
  filestore: 'Filestore',
  vpc: 'Virtual Private Cloud',
  virtualprivatecloud: 'Virtual Private Cloud',
  cloudloadbalancing: 'Cloud Load Balancing',
  loadbalancer: 'Cloud Load Balancing',
  cloudlb: 'Cloud Load Balancing',
  clouddns: 'Cloud DNS',
  cloudcdn: 'Cloud CDN',
  cloudarmor: 'Cloud Armor',
  cloudnat: 'Cloud NAT',
  cloudvpn: 'Cloud VPN',
  pubsub: 'Pub/Sub',
  cloudpubsub: 'Pub/Sub',
  eventarc: 'Eventarc',
  cloudtasks: 'Cloud Tasks',
  cloudscheduler: 'Cloud Scheduler',
  bigquery: 'BigQuery',
  dataflow: 'Dataflow',
  dataproc: 'Dataproc',
  cloudcomposer: 'Cloud Composer',
  looker: 'Looker',
  lookerstudio: 'Looker Studio',
  vertexai: 'Vertex AI',
  aiplatform: 'AI Platform',
  naturallanguageapi: 'Natural Language API',
  visionapi: 'Vision API',
  speechtotext: 'Speech-to-Text',
  dialogflow: 'Dialogflow',
  documentai: 'Document AI',
  cloudiam: 'Cloud IAM',
  iam: 'Cloud IAM',
  identityawareproxy: 'Identity-Aware Proxy',
  iap: 'Identity-Aware Proxy',
  cloudkms: 'Cloud KMS',
  kms: 'Cloud KMS',
  secretmanager: 'Secret Manager',
  securitycommandcenter: 'Security Command Center',
  cloudmonitoring: 'Cloud Monitoring',
  cloudlogging: 'Cloud Logging',
  cloudtrace: 'Cloud Trace',
  cloudbuild: 'Cloud Build',
  artifactregistry: 'Artifact Registry',
  clouddeploy: 'Cloud Deploy',
  containerregistry: 'Container Registry',
  subnet: 'Subnetwork',
  subnetwork: 'Subnetwork',
  region: 'Region',
  zone: 'Zone',
  project: 'Project',
  database: 'Firestore', // Map generic database to a service that uses Databases category icon
  storage: 'Cloud Storage',
};

export async function buildElkGraph(
  adac: AdacConfig,
  options: BuildElkGraphOptions = {}
): Promise<ElkNode> {
  const warn: Warn = options.onWarning ?? ((m) => console.warn(m));
  // only the providers this file uses are looked up; a missing icon package is
  // reported once here, and its services are drawn without icons
  const iconSets = await loadIconSets(neededIconProviders(adac), warn);
  const { map: ICON_MAP, normalized: NORMALIZED_MAP } = iconSets.aws;
  const { map: GCP_ICON_MAP, normalized: GCP_NORMALIZED_MAP } = iconSets.gcp;
  const { map: AZURE_ICON_MAP } = iconSets.azure;
  // an icon file that cannot be found is reported once, however many services use it
  const reportedMessages = new Set<string>();
  const warnOnce: Warn = (message) => {
    if (reportedMessages.has(message)) return;
    reportedMessages.add(message);
    warn(message);
  };
  // icon nodes are as wide as their icon; other engines keep label-wide cards
  const declarativeStyle = options.declarativeStyle ?? true;
  // the other engines flatten the declarative layout, so defaults are elk-only
  const layoutDefaults = declarativeStyle
    ? resolveLayoutDefaults(
        adac.layoutOptions?.defaults,
        options.layoutDefaults,
        warn
      )
    : undefined;
  const globalLayout = normalizeLayoutOptions(
    adac.layoutOptions,
    warn,
    layoutDefaults
  );
  const iconSize = globalLayout.iconSize;
  const leafGeom = computeLeafBoxGeometry(iconSize, globalLayout.labelSize);
  const LEAF_WIDTH_DYNAMIC = leafGeom.width;
  const IMPLICIT_HEIGHT_DYNAMIC = leafGeom.implicitHeight;
  const iconScaleX = Math.max(1, iconSize.width / DEFAULT_ICON_SIZE);
  const iconScaleY = Math.max(1, iconSize.height / DEFAULT_ICON_SIZE);
  const iconScaleMax = Math.max(iconScaleX, iconScaleY);

  const containerLayoutOptions: Record<string, string> = {
    ...CONTAINER_LAYOUT_OPTIONS,
    'elk.spacing.nodeNode': String(Math.round(50 * iconScaleMax)),
    'elk.layered.spacing.nodeNodeBetweenLayers': String(
      Math.round((globalLayout.edgeLabels ? 110 : 48) * iconScaleX)
    ),
    'elk.padding':
      globalLayout.containerStyle === 'corner-icon'
        ? COMPACT_CONTAINER_PADDING
        : CONTAINER_PADDING,
  };
  const appliedDefaults = describeAppliedDefaults(
    globalLayout.provenance,
    layoutDefaults
  );
  if (appliedDefaults) {
    options.onDebug?.(`Layout defaults applied: ${appliedDefaults}`);
  }

  const nodesMap = new Map<string, ElkNode>();
  const edges: ElkEdge[] = [];

  // Root node (Cloud Region usually, or just canvas)
  const rootChildren: ElkNode[] = [];

  // Detect cloud provider(s) — used to select icon sets
  const providers = new Set<string>(
    (adac.infrastructure?.clouds || []).map((c: AdacCloud) =>
      (c.provider || 'aws').toLowerCase()
    )
  );
  const isGcp = providers.has('gcp');
  const isAzure = providers.has('azure');

  const estimatedNodeCount =
    (adac.applications || []).length +
    (adac.infrastructure?.clouds || []).reduce(
      (sum, c) => sum + (c.services || []).length,
      0
    );
  const estimatedEdgeCount = (adac.connections || []).length;
  const isDenseGraph = estimatedNodeCount > 40 || estimatedEdgeCount > 80;
  const edgeRoutingMode = options.edgeRoutingMode ?? DEFAULT_EDGE_ROUTING_MODE;
  const edgeSpacing = isDenseGraph
    ? {
        nodeNodeBetweenLayers: String(Math.round(180 * iconScaleX)),
        edgeNodeBetweenLayers: String(Math.round(100 * iconScaleMax)),
        edgeEdgeBetweenLayers: '60',
      }
    : {
        nodeNodeBetweenLayers: String(Math.round(140 * iconScaleX)),
        edgeNodeBetweenLayers: String(Math.round(60 * iconScaleMax)),
        edgeEdgeBetweenLayers: '30',
      };
  const getIconPath = async (
    key: string,
    forceProvider?: 'aws' | 'gcp' | 'azure'
  ) => {
    if (!key) return undefined;
    const provider =
      forceProvider || (isAzure ? 'azure' : isGcp ? 'gcp' : 'aws');

    if (provider === 'gcp') {
      return await getGcpIconPath(key);
    }
    if (provider === 'azure') {
      return await getAzureIconPath(key);
    }
    return await getAwsIconPath(key);
  };

  // --- AWS Icon resolution ---
  const getAwsIconPath = async (key: string) => {
    if (!key) return undefined;

    // 1. Direct Lookup
    if (ICON_MAP[key]) return await resolveAwsAssetPath(ICON_MAP[key]);

    const lowerKey = normalizeKey(key);

    // 2. Alias Lookup
    if (ALIASES[lowerKey] && ICON_MAP[ALIASES[lowerKey]]) {
      return await resolveAwsAssetPath(ICON_MAP[ALIASES[lowerKey]]);
    }

    // 3. Normalized Lookup
    if (NORMALIZED_MAP.has(lowerKey)) {
      return await resolveAwsAssetPath(ICON_MAP[NORMALIZED_MAP.get(lowerKey)!]);
    }

    // 4. Fuzzy / Substring Lookup
    for (const [nKey, originalKey] of NORMALIZED_MAP.entries()) {
      if (nKey.includes(lowerKey) || lowerKey.includes(nKey)) {
        return await resolveAwsAssetPath(ICON_MAP[originalKey]);
      }
    }

    // 5. Fallback for generics
    if (lowerKey.includes('database') || lowerKey.includes('db'))
      return await resolveAwsAssetPath(ICON_MAP['AWS::RDS']);
    if (lowerKey.includes('user'))
      return await resolveAwsAssetPath(ICON_MAP['AWS::IAM::User']);
    if (lowerKey.includes('client'))
      return await resolveAwsAssetPath(ICON_MAP['AWS::IAM::User']);

    return undefined;
  };

  // --- GCP Icon resolution ---
  const getGcpIconPath = async (key: string) => {
    if (!key) return undefined;

    // 1. Direct lookup in GCP map
    if (GCP_ICON_MAP[key]) return await resolveGcpAssetPath(GCP_ICON_MAP[key]);

    const lowerKey = normalizeKey(key);

    // 2. GCP Alias lookup
    if (GCP_ALIASES[lowerKey] && GCP_ICON_MAP[GCP_ALIASES[lowerKey]]) {
      return await resolveGcpAssetPath(GCP_ICON_MAP[GCP_ALIASES[lowerKey]]);
    }

    // 3. Normalized lookup
    if (GCP_NORMALIZED_MAP.has(lowerKey)) {
      return await resolveGcpAssetPath(
        GCP_ICON_MAP[GCP_NORMALIZED_MAP.get(lowerKey)!]
      );
    }

    // 4. Fuzzy / partial match
    for (const [nKey, originalKey] of GCP_NORMALIZED_MAP.entries()) {
      if (nKey.includes(lowerKey) || lowerKey.includes(nKey)) {
        return await resolveGcpAssetPath(GCP_ICON_MAP[originalKey]);
      }
    }

    return undefined;
  };

  // --- Azure Icon resolution ---
  const getAzureIconPath = async (key: string) => {
    if (!key) return undefined;

    // 1. Direct lookup in Azure map
    if (AZURE_ICON_MAP[key])
      return await resolveAzureAssetPath(AZURE_ICON_MAP[key]);

    const lowerKey = normalizeKey(key);

    // 2. Normalized lookup
    if (AZURE_ICON_MAP[lowerKey]) {
      return await resolveAzureAssetPath(AZURE_ICON_MAP[lowerKey]);
    }

    // 3. Fuzzy / partial match
    for (const [originalKey, iconPath] of Object.entries(AZURE_ICON_MAP)) {
      const normalized = normalizeKey(originalKey);
      if (normalized.includes(lowerKey) || lowerKey.includes(normalized)) {
        return await resolveAzureAssetPath(iconPath);
      }
    }

    return undefined;
  };

  const resolveAwsAssetPath = async (relativePath?: string) =>
    await resolveProviderAssetPath('aws', relativePath, warnOnce);
  const resolveGcpAssetPath = async (relativePath?: string) =>
    await resolveProviderAssetPath('gcp', relativePath, warnOnce);
  const resolveAzureAssetPath = async (relativePath?: string) =>
    await resolveProviderAssetPath('azure', relativePath, warnOnce);

  const getServiceType = (service: AdacService): string => {
    return service.service || service.subtype || service.type || 'unknown';
  };

  // Detect if a cloud is GCP-based
  const isGcpCloud = (cloud: AdacCloud) =>
    (cloud.provider || '').toLowerCase() === 'gcp';

  // Detect if a cloud is Azure-based
  const isAzureCloud = (cloud: AdacCloud) =>
    (cloud.provider || '').toLowerCase() === 'azure';

  const getProviderIconPath = async (
    key: string,
    isAzureProvider: boolean,
    isGcpProvider: boolean
  ) => {
    if (isAzureProvider) return await getAzureIconPath(key);
    if (isGcpProvider) return await getGcpIconPath(key);
    return await getAwsIconPath(key);
  };

  const isSubnetNode = (node: ElkNode) => {
    const role = node.properties?.nodeRole;
    if (role === 'subnet') return true;
    if (role !== undefined) return false;

    const cssClass = node.properties?.cssClass;
    return typeof cssClass === 'string' && cssClass.includes('subnet');
  };

  // Select STYLES based on cloud provider
  const getStylesForCloud = (cloud: AdacCloud) => {
    if (isAzureCloud(cloud)) return AZURE_STYLES;
    if (isGcpCloud(cloud)) return GCP_STYLES;
    return STYLES;
  };

  const detectIconForApp = async (app: AdacApplication) => {
    // 1. Prefer AI Inference
    if (app.insight_tags?.icon) {
      const p = await getIconPath(app.insight_tags.icon);
      if (p) return p;
    }

    // Check technology for generic matches
    const tech = (app.technology || '').toLowerCase();
    if (
      tech.includes('react') ||
      tech.includes('vue') ||
      tech.includes('angular')
    )
      return await getIconPath('Front-End Web & Mobile');
    if (
      tech.includes('node') ||
      tech.includes('java') ||
      tech.includes('python')
    )
      return await getIconPath('Compute');

    // Generic type fallback mapping
    const visualIcon = (app as { visual?: { icon?: unknown } }).visual?.icon;
    if (typeof visualIcon === 'string' && visualIcon.trim() !== '') {
      const explicitIcon = await getIconPath(visualIcon);
      if (explicitIcon) return explicitIcon;
    }
    const type = (app.type || '').toLowerCase();
    if (type === 'frontend' || type === 'web' || type === 'ui') {
      return (
        (await getIconPath('Front-End Web & Mobile')) ||
        (await getIconPath('Application'))
      );
    }
    if (type === 'backend' || type === 'api' || type === 'service') {
      if (isGcp) return await getGcpIconPath('cloud-run');
      if (isAzure)
        return (
          (await getAzureIconPath('app-service')) ||
          (await getIconPath('Compute'))
        );
      return await getIconPath('Compute');
    }
    if (type === 'worker' || type === 'job' || type === 'task') {
      if (isGcp) return await getGcpIconPath('cloud-functions');
      if (isAzure)
        return (
          (await getAzureIconPath('azure-functions')) ||
          (await getIconPath('Compute'))
        );
      return await getIconPath('Compute');
    }
    if (type === 'database' || type === 'db') {
      return await getIconPath('database');
    }

    // Fallbacks
    return (
      (await getIconPath(app.type)) ||
      (isGcp
        ? await getGcpIconPath('compute-engine')
        : await getIconPath('Application'))
    );
  };

  // Choose a per-node layer constraint so the diagram reads in flow order:
  // entry points pinned to the FIRST layer, data stores pinned to the LAST.
  const layerConstraintFor = (
    typeKey: string
  ): 'FIRST' | 'LAST' | undefined => {
    const t = (typeKey || '').toLowerCase();
    if (ENTRY_NODE_TYPES.has(t)) return 'FIRST';
    if (STORAGE_SERVICE_TYPES.has(t)) return 'LAST';
    return undefined;
  };

  const buildLeafLayoutOptions = (
    typeKey: string,
    minW: number,
    minH: number
  ): Record<string, string> => {
    const opts: Record<string, string> = {
      ...LEAF_NODE_LAYOUT_OPTIONS,
      'elk.nodeSize.minimum': `(${minW}, ${minH})`,
    };
    const layer = layerConstraintFor(typeKey);
    if (layer) opts['elk.layered.layering.layerConstraint'] = layer;
    return opts;
  };

  const calcNodeWidth = (label: string, contents: string[] = []): number => {
    const longestText = [label, ...contents].reduce(
      (longest, text) => (text.length > longest.length ? text : longest),
      label
    );
    const charW = globalLayout.labelSize
      ? Math.max(NODE_LABEL_CHAR_WIDTH, globalLayout.labelSize * 0.56)
      : NODE_LABEL_CHAR_WIDTH;
    const minCardW = Math.max(80, Math.round(iconSize.width + 38));
    return Math.max(
      minCardW,
      longestText.length * charW + NODE_LABEL_HORIZONTAL_PADDING
    );
  };

  const leafWidth = (label: string): number =>
    declarativeStyle ? LEAF_WIDTH_DYNAMIC : calcNodeWidth(label);

  // 1. Create Nodes for Applications
  for (const app of adac.applications || []) {
    const iconPath = await detectIconForApp(app);
    const labelText = app.name || app.id;
    let dynamicW = calcNodeWidth(labelText, app.contents ?? []);

    const appLabelSize = app.visual?.style?.labelSize;
    const appGeom =
      appLabelSize !== undefined
        ? computeLeafBoxGeometry(iconSize, appLabelSize)
        : leafGeom;
    let dynamicH = Math.max(100, appGeom.height + 10);
    if (app.contents?.length) {
      dynamicH += app.contents.length * 35 + 25;
      dynamicW += 20;
    }

    // an app that lists contents needs its full card
    const iconBox = declarativeStyle && !app.contents?.length;
    const nodeW = iconBox ? appGeom.width : dynamicW;
    const nodeH = iconBox ? appGeom.height : dynamicH;

    const node: ElkNode = {
      id: app.id,
      width: nodeW,
      height: nodeH,
      labels: [{ text: labelText }],
      properties: {
        type: 'app',
        iconPath,
        title: app.type,
        direction: app.direction,
        contents: app.contents,
        isStacked: app.type === 'cluster',
      },
      layoutOptions: buildLeafLayoutOptions(app.type || '', nodeW, nodeH),
    };
    nodesMap.set(app.id, node);
  }

  // 1.5 Create Nodes for Logical Groups
  const logicalGroups = new Set<string>();
  const collectGroup = (obj: AdacApplication | AdacService) => {
    if (obj.insight_tags?.group) logicalGroups.add(obj.insight_tags.group);
  };

  (adac.applications || []).forEach(collectGroup);
  (adac.infrastructure?.clouds || []).forEach((c: AdacCloud) =>
    (c.services || []).forEach(collectGroup)
  );

  logicalGroups.forEach((groupName) => {
    const groupId = `group-${groupName.replace(/\s+/g, '-')}`;
    const node: ElkNode = {
      id: groupId,
      // Treated as minimums by CONTAINER_LAYOUT_OPTIONS; ELK grows them as
      // children are added during the hierarchy pass.
      width: 320,
      height: 220,
      labels: [{ text: groupName }],
      children: [],
      properties: {
        type: 'container',
        cssClass: 'aws-compute-cluster', // Reuse style
        title: 'Logical Group',
      },
      layoutOptions: {
        ...containerLayoutOptions,
        'elk.nodeSize.minimum': '(320, 220)',
      },
    };
    nodesMap.set(groupId, node);
  });

  // 2. Create Nodes for Infrastructure Services (Pass 1)
  for (const cloud of adac.infrastructure?.clouds || []) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const cloudStyles = getStylesForCloud(cloud) as any;
    const gcpCloud = isGcpCloud(cloud);

    for (const service of cloud.services || []) {
      let width = 80;
      let height = 100;
      let style: { type: string; style: string; cssClass?: string } =
        cloudStyles.service;

      const typeKey = getServiceType(service);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const cfg = (service.config || service.configuration || {}) as any;

      // Identify Containers
      const runsApps = service.runs && service.runs.length > 0;

      if (gcpCloud) {
        // GCP container detection
        if (typeKey === 'vpc' || typeKey === 'virtual-private-cloud') {
          width = 400;
          height = 400;
          style = cloudStyles.vpc;
        } else if (typeKey === 'subnet' || typeKey === 'subnetwork') {
          width = 250;
          height = 250;
          style = cloudStyles.subnet;
        } else if (typeKey === 'zone') {
          width = 300;
          height = 300;
          style = cloudStyles.zone || GCP_STYLES.zone;
        } else if (typeKey === 'region') {
          width = 450;
          height = 350;
          style = cloudStyles.region || GCP_STYLES.region;
        } else if (
          runsApps ||
          [
            'gke',
            'google-kubernetes-engine',
            'cloud-run',
            'compute-engine',
            'app-engine',
          ].includes(typeKey)
        ) {
          width = 300;
          height = 250;
          style = cloudStyles.compute;
        }
      } else if (isAzureCloud(cloud)) {
        // Azure container detection
        if (
          typeKey === 'vpc' ||
          typeKey === 'resource-group' ||
          typeKey === 'virtual-network' ||
          typeKey === 'vnet'
        ) {
          width = 400;
          height = 400;
          style = cloudStyles.vpc;
        } else if (typeKey === 'subnet') {
          width = 250;
          height = 250;
          style = cloudStyles.subnet;
        } else if (typeKey === 'region' || typeKey === 'subscription') {
          width = 450;
          height = 350;
          style = cloudStyles.region;
        } else if (
          runsApps ||
          ['aks', 'compute', 'vm', 'container'].includes(typeKey)
        ) {
          width = 300;
          height = 250;
          style = cloudStyles.compute;
        }
      } else {
        // AWS container detection
        if (typeKey === 'vpc') {
          width = 400;
          height = 400;
          style = cloudStyles.vpc;
        } else if (typeKey === 'subnet') {
          width = 250;
          height = 250;
          const isPublic = cfg.public_access === true || cfg.public === true;
          style = isPublic
            ? cloudStyles.publicSubnet || STYLES.publicSubnet
            : cloudStyles.privateSubnet || STYLES.privateSubnet;
        } else if (
          runsApps ||
          ['ecs-fargate', 'eks', 'ecs', 'ec2'].includes(typeKey)
        ) {
          width = 300;
          height = 250;
          style = cloudStyles.compute;
        }
      }

      // Icon Resolution strategy
      const isAzureProvider = isAzureCloud(cloud);
      const isPublicSubnet =
        typeKey === 'subnet' &&
        (cfg.public_access === true || cfg.public === true);
      const serviceVisualIcon =
        typeof service.visual?.icon === 'string' &&
        service.visual.icon.trim() !== ''
          ? service.visual.icon
          : undefined;
      const serviceIconKey =
        serviceVisualIcon ||
        (typeKey === 'subnet' && !isAzureProvider && !gcpCloud
          ? isPublicSubnet
            ? 'Public subnet'
            : 'Private subnet'
          : typeKey);
      let iconPath = await getProviderIconPath(
        serviceIconKey,
        isAzureProvider,
        gcpCloud
      );

      if (service.insight_tags?.icon) {
        const aiIcon = await getProviderIconPath(
          service.insight_tags.icon,
          isAzureProvider,
          gcpCloud
        );
        if (aiIcon) iconPath = aiIcon;
      }
      const isContainer = style.type === 'container';
      const hideFallbackIcon =
        service.visual?.style?.showIcon === false ||
        (isContainer &&
          service.visual?.style?.borderless === true &&
          (!service.name || service.name.trim() === '') &&
          !service.visual?.icon &&
          !service.insight_tags?.icon);

      // Fallback: try generic icon
      if (!iconPath && !hideFallbackIcon) {
        const fallbackIconKey = isAzureProvider
          ? 'compute'
          : gcpCloud
            ? 'compute-engine'
            : 'General resource icon';
        iconPath = await getProviderIconPath(
          fallbackIconKey,
          isAzureProvider,
          gcpCloud
        );
      }
      if (service.visual?.style?.showIcon === false) {
        iconPath = undefined;
      }

      const isStackedSvc =
        (service.runs && service.runs.length > 1) ||
        (cfg && cfg.instances > 1) ||
        [
          'eks',
          'ecs',
          'aks',
          'azure-kubernetes-service',
          'rds',
          'aurora',
          'dynamodb',
          'msk',
          'kafka',
          'elasticache',
          'redis',
        ].includes(typeKey);

      const svcLabel = service.name || service.id;
      const svcLabelSize = service.visual?.style?.labelSize;
      const svcGeom =
        svcLabelSize !== undefined
          ? computeLeafBoxGeometry(iconSize, svcLabelSize)
          : leafGeom;
      const dynamicW = isContainer
        ? width
        : declarativeStyle
          ? svcGeom.width
          : calcNodeWidth(svcLabel);
      const dynamicH = isContainer
        ? height
        : declarativeStyle
          ? svcGeom.height
          : Math.max(100, svcGeom.height + 10);

      const node: ElkNode = {
        id: service.id,
        width: dynamicW,
        height: dynamicH,
        labels: [{ text: svcLabel }],
        children: [],
        properties: {
          type: style.type,
          cssClass: style.cssClass,
          nodeRole:
            typeKey === 'subnet' || typeKey === 'subnetwork'
              ? 'subnet'
              : undefined,
          iconPath: iconPath,
          direction: service.direction,
          description: service.description || typeKey,
          isStacked: Boolean(isStackedSvc),
        },
        layoutOptions: isContainer
          ? {
              ...containerLayoutOptions,
              'elk.nodeSize.minimum': `(${width}, ${height})`,
            }
          : buildLeafLayoutOptions(typeKey, dynamicW, dynamicH),
      };
      nodesMap.set(service.id, node);
    }
  }

  // 3. Build Hierarchy (Pass 2)
  const placedNodeIds = new Set<string>();

  // Helper to place item in logical group if no infra parent
  const tryPlaceInLogicalGroup = (
    node: ElkNode,
    aiTags: AdacApplication['insight_tags']
  ) => {
    if (aiTags?.group) {
      const groupId = `group-${aiTags.group.replace(/\s+/g, '-')}`;
      const groupNode = nodesMap.get(groupId);
      if (groupNode && !placedNodeIds.has(node.id)) {
        if (!groupNode.children) groupNode.children = [];
        groupNode.children.push(node);
        placedNodeIds.add(node.id);
        return true;
      }
    }
    return false;
  };

  // Note: apps are placed by the service pass (via `runs`) or by the orphan
  // sweep further down — there's intentionally no standalone app placement
  // pass here, so a service's `runs:` claim always wins over `insight_tags.group`.

  // Process Services to assign Logic Parents
  const subnetToVpcMap = new Map<string, string>();

  // First pass: Build subnet to VPC mapping
  (adac.infrastructure?.clouds || []).forEach((cloud: AdacCloud) => {
    (cloud.services || []).forEach((service: AdacService) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const cfg = (service.config || service.configuration || {}) as any;
      const svcType = getServiceType(service);
      if (
        (svcType === 'subnet' || svcType === 'subnetwork') &&
        (cfg.vpc || cfg.vnet)
      ) {
        subnetToVpcMap.set(service.id, cfg.vpc || cfg.vnet);
      }
    });
  });

  (adac.infrastructure?.clouds || []).forEach((cloud: AdacCloud) => {
    (cloud.services || []).forEach((service: AdacService) => {
      const node = nodesMap.get(service.id)!;
      let parentId: string | undefined;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const cfg = (service.config || service.configuration || {}) as any;

      // Check config for parent reference (VPC/Subnet)
      if (cfg) {
        // AZ Logic (Implicit AZ Container)
        const az = cfg.availability_zone;
        if (typeof az === 'string' && cfg.vpc) {
          const vpcId = cfg.vpc;
          const azId = `${vpcId}-${az}`;

          if (!nodesMap.has(azId)) {
            // Create Implicit AZ Node in nodesMap
            const azNode: ElkNode = {
              id: azId,
              width: 300,
              height: 300,
              labels: [{ text: `AZ: ${az}` }],
              children: [],
              properties: {
                type: 'container',
                cssClass: 'aws-az',
                title: 'Availability Zone',
              },
              layoutOptions: {
                ...containerLayoutOptions,
                'elk.nodeSize.minimum': '(300, 300)',
              },
            };
            nodesMap.set(azId, azNode);
            if (nodesMap.has(vpcId)) {
              const vpc = nodesMap.get(vpcId)!;
              if (!vpc.children) vpc.children = [];
              vpc.children.push(azNode);
              placedNodeIds.add(azId);
            }
          }
          if (getServiceType(service) === 'subnet') parentId = azId;
        } else if (cfg.vpc) {
          parentId = cfg.vpc;
        }
      }

      // Unified subnets resolution
      const subnets =
        service.subnets || cfg?.subnets || (cfg?.subnet ? [cfg.subnet] : []);
      if (subnets.length > 0) {
        if (subnets.length === 1) {
          parentId = subnets[0];
        } else {
          const subnetVpcIds = new Map<string, string>();
          subnets.forEach((subnetId: string) => {
            const vpcId = subnetToVpcMap.get(subnetId);
            if (vpcId) subnetVpcIds.set(subnetId, vpcId);
          });

          const uniqueVpcIds = new Set(subnetVpcIds.values());
          if (uniqueVpcIds.size === 1) {
            parentId = Array.from(uniqueVpcIds)[0];
          } else if (uniqueVpcIds.size > 1) {
            console.warn(
              `Service ${service.id} references subnets across multiple VPCs: ${Array.from(
                subnetVpcIds.entries()
              )
                .map(([subnetId, vpcId]) => `${subnetId}->${vpcId}`)
                .join(', ')}`
            );
          }
        }
      }

      // Fallback parent logic
      if (!parentId) {
        if (cfg?.vpc || cfg?.vnet) {
          parentId = cfg.vpc || cfg.vnet;
        }
      }

      // Prevent Self-Cycle
      if (parentId === service.id) parentId = undefined;

      // Claim Apps (runs)
      const runsApps = service.runs && service.runs.length > 0;
      if (runsApps) {
        service.runs?.forEach((appId: string) => {
          if (placedNodeIds.has(appId)) return;
          const appNode = nodesMap.get(appId);
          if (appNode) {
            node.children?.push(appNode);
            placedNodeIds.add(appId);
          }
        });
      }

      // Place this service in Parent
      if (
        parentId &&
        nodesMap.has(parentId) &&
        parentId !== service.id &&
        !placedNodeIds.has(service.id)
      ) {
        const parent = nodesMap.get(parentId)!;
        if (!parent.children) parent.children = [];
        parent.children.push(node);
        placedNodeIds.add(service.id);
      }

      // If NOT placed in infra, try Logical Group
      if (!placedNodeIds.has(service.id)) {
        tryPlaceInLogicalGroup(node, service.insight_tags);
      }
    });
  });

  // 4. Handle Orphans (Services & Apps)
  // Create a default "Utility / Shared Infrastructure" Group for unplaced items
  const utilityGroupId = 'group-utility-shared';
  let utilityGroupCreated = false;

  const ensureUtilityGroup = () => {
    if (utilityGroupCreated) return;
    if (nodesMap.has(utilityGroupId)) {
      utilityGroupCreated = true;
      return;
    }

    const node: ElkNode = {
      id: utilityGroupId,
      width: 320,
      height: 220,
      labels: [{ text: 'Shared Infrastructure' }],
      children: [],
      properties: {
        type: 'container',
        cssClass: 'aws-compute-cluster',
        title: 'Shared Services',
      },
      layoutOptions: {
        ...containerLayoutOptions,
        'elk.nodeSize.minimum': '(320, 220)',
      },
    };
    nodesMap.set(utilityGroupId, node);
    rootChildren.push(node); // Add to root
    utilityGroupCreated = true;
  };

  // Scan Infrastructure for Orphans
  (adac.infrastructure?.clouds || []).forEach((cloud: AdacCloud) => {
    (cloud.services || []).forEach((service: AdacService) => {
      if (!placedNodeIds.has(service.id)) {
        // Try logical group first
        if (
          tryPlaceInLogicalGroup(
            nodesMap.get(service.id)!,
            service.insight_tags
          )
        )
          return;

        const type = getServiceType(service);

        // Assign compute/DB orphans to the VPC with most subnets.
        const defaultVpcId = selectDefaultVpcId(subnetToVpcMap);

        // shared with the validator, whose container warning relies on it
        const isVpcBound = VPC_BOUND_TYPES.has(type);

        if (isVpcBound && defaultVpcId) {
          const vpcNode = nodesMap.get(defaultVpcId);
          if (vpcNode) {
            // Find all subnets inside this VPC
            const subnets: ElkNode[] = [];
            const findSubnets = (node: ElkNode) => {
              if (isSubnetNode(node)) {
                subnets.push(node);
              }
              node.children?.forEach(findSubnets);
            };
            findSubnets(vpcNode);

            if (subnets.length > 0) {
              // Balance across subnets by picking the one with the fewest children
              subnets.sort(
                (a, b) => (a.children?.length || 0) - (b.children?.length || 0)
              );
              const targetSubnet = subnets[0];
              if (!targetSubnet.children) targetSubnet.children = [];
              targetSubnet.children.push(nodesMap.get(service.id)!);
            } else {
              // Fallback to VPC root if no subnets exist
              if (!vpcNode.children) vpcNode.children = [];
              vpcNode.children.push(nodesMap.get(service.id)!);
            }
            placedNodeIds.add(service.id);
            return;
          }
        }

        // Else, place in Utility Group if it looks like a backend service
        // If it's a major container like VPC, it goes to root (already handled?)
        // VPCs are containers, usually not placed inside others.
        if (
          type === 'vpc' ||
          type === 'virtual-network' ||
          type === 'resource-group' ||
          type === 'vnet'
        ) {
          // VPCs, VNets, and Resource Groups go to root
          const vpcNode = nodesMap.get(service.id)!;
          if (!rootChildren.includes(vpcNode)) rootChildren.push(vpcNode);
          placedNodeIds.add(service.id);
          return;
        }

        // A container that holds other items is a top-level boundary itself
        const orphan = nodesMap.get(service.id)!;
        if (
          declarativeStyle &&
          orphan.properties?.type === 'container' &&
          orphan.children?.length
        ) {
          if (!rootChildren.includes(orphan)) rootChildren.push(orphan);
          placedNodeIds.add(service.id);
          return;
        }

        if (declarativeStyle && adac.layoutOptions?.theme !== 'dotted') {
          if (!rootChildren.includes(orphan)) rootChildren.push(orphan);
          placedNodeIds.add(service.id);
          return;
        }

        ensureUtilityGroup();
        const group = nodesMap.get(utilityGroupId)!;
        group.children?.push(orphan);
        placedNodeIds.add(service.id);
      }
    });
  });

  // Scan Apps for Orphans
  (adac.applications || []).forEach((app: AdacApplication) => {
    if (!placedNodeIds.has(app.id)) {
      if (tryPlaceInLogicalGroup(nodesMap.get(app.id)!, app.insight_tags))
        return;

      // Place in Utility? Or just root?
      const type = (app.type || '').toLowerCase();
      if (['user', 'client', 'internet', 'browser', 'mobile'].includes(type)) {
        const n = nodesMap.get(app.id)!;
        if (!rootChildren.includes(n)) rootChildren.push(n); // Keep in root
      } else {
        ensureUtilityGroup();
        const group = nodesMap.get(utilityGroupId)!;
        group.children?.push(nodesMap.get(app.id)!);
      }
      placedNodeIds.add(app.id);
    }
  });

  // 5. Edges and Implicit Nodes
  // (adac.connections || []).forEach((conn) => {
  for (const conn of adac.connections || []) {
    //
    const from = conn.from || conn.source;
    const to = conn.to || conn.target;

    if (!from || !to) continue; // Skip invalid connections

    // Check if Endpoints exist, if not create implicit "External" nodes
    // [from, to].forEach(async (endpointId) => {
    for (const endpointId of [from, to]) {
      if (!nodesMap.has(endpointId)) {
        // Smart Implicit Node Detection
        // Use appropriate icon set based on provider
        let icon: string | undefined;
        const lowerId = endpointId.toLowerCase();

        if (isGcp) {
          // GCP implicit node icons
          if (lowerId.includes('user') || lowerId.includes('internet'))
            icon = await getGcpIconPath('project');
          else if (lowerId.includes('client'))
            icon = await getGcpIconPath('project');
          else icon = await getGcpIconPath('cloud-load-balancing');
        } else {
          // AWS implicit node icons
          icon = await getAwsIconPath('Internet');
          if (lowerId.includes('user')) icon = await getAwsIconPath('User');
          else if (lowerId.includes('client'))
            icon = await getAwsIconPath('Client');
          else if (lowerId.includes('frontend'))
            icon = await getAwsIconPath('Application');
          else if (lowerId.includes('backend'))
            icon = await getAwsIconPath('Compute');
        }

        // External user/client/internet/frontend nodes are entry points;
        // pin them to the first layer so the diagram reads in flow order.
        const isEntry =
          lowerId.includes('user') ||
          lowerId.includes('client') ||
          lowerId.includes('internet') ||
          lowerId.includes('frontend') ||
          lowerId.includes('browser') ||
          lowerId.includes('mobile');

        const implicitLayoutOptions: Record<string, string> = {
          ...LEAF_NODE_LAYOUT_OPTIONS,
          'elk.nodeSize.minimum': `(${leafWidth(endpointId)}, ${IMPLICIT_HEIGHT_DYNAMIC})`,
        };
        if (isEntry) {
          implicitLayoutOptions['elk.layered.layering.layerConstraint'] =
            'FIRST';
        }

        const implicitNode: ElkNode = {
          id: endpointId,
          width: leafWidth(endpointId),
          height: IMPLICIT_HEIGHT_DYNAMIC,
          labels: [{ text: endpointId }],
          properties: {
            type: 'node',
            iconPath: icon,
            description: 'External System',
          },
          layoutOptions: implicitLayoutOptions,
        };
        nodesMap.set(endpointId, implicitNode);
        rootChildren.push(implicitNode); // Implicit nodes are always top-level
      }
    }

    const edgeId = conn.id || `${from}->${to}`;
    const routed = layoutConnection(
      conn,
      edgeId,
      nodesMap.get(from),
      nodesMap.get(to),
      globalLayout
    );
    const edgeLabel =
      conn.label ?? (globalLayout.edgeLabels ? conn.type : undefined);
    const edgeProps =
      routed.properties || conn.legend
        ? {
            ...(routed.properties || {}),
            ...(conn.legend ? { legendLabel: conn.legend } : {}),
          }
        : undefined;
    edges.push({
      id: edgeId,
      sources: [routed.sourceRef],
      targets: [routed.targetRef],
      ...(edgeLabel ? { labels: [{ text: edgeLabel }] } : {}),
      ...(edgeProps ? { properties: edgeProps } : {}),
    });
  }

  // Final Sweep: Add any top-level nodes (Logical Groups) to root if not present
  nodesMap.forEach((node, id) => {
    if (id.startsWith('group-') && !rootChildren.includes(node)) {
      // Only add if it has children?
      if (node.children && node.children.length > 0) {
        rootChildren.push(node);
      }
    }
  });

  const rootNode: ElkNode = {
    id: 'root',
    properties: {
      type: 'container',
      cssClass: isGcp ? 'gcp-root' : 'aws-root',
      ...(adac.metadata?.name ? { diagramTitle: adac.metadata.name } : {}),
    },
    layoutOptions: {
      'elk.algorithm': 'layered',
      'elk.direction': 'RIGHT',
      // Compound layout bypasses ELK's connected-component packing.
      // Flat graphs have no hierarchy-crossing edges to resolve.
      'elk.hierarchyHandling': rootChildren.some((n) => n.children?.length)
        ? 'INCLUDE_CHILDREN'
        : 'SEPARATE_CHILDREN',
      'elk.edgeRouting': edgeRoutingMode,
      // Keep the declared order of siblings wherever crossings do not decide it
      'elk.layered.considerModelOrder.strategy': 'NODES_AND_EDGES',

      'elk.layered.spacing.nodeNodeBetweenLayers':
        edgeSpacing.nodeNodeBetweenLayers,
      'elk.spacing.nodeNode': String(Math.round(80 * iconScaleY)),
      'elk.spacing.edgeNode': '30',
      'elk.spacing.edgeEdge': '15',
      'elk.layered.spacing.edgeNodeBetweenLayers':
        edgeSpacing.edgeNodeBetweenLayers,
      'elk.layered.spacing.edgeEdgeBetweenLayers':
        edgeSpacing.edgeEdgeBetweenLayers,

      'elk.layered.nodePlacement.strategy': 'BRANDES_KOEPF',
      'elk.layered.nodePlacement.bk.fixedAlignment': 'BALANCED',
      'elk.layered.nodePlacement.favorStraightEdges': 'true',
      'elk.layered.crossingMinimization.strategy': 'LAYER_SWEEP',
      'elk.layered.layering.strategy': 'NETWORK_SIMPLEX',
      'elk.layered.thoroughness': isDenseGraph ? '7' : '10',
      'elk.layered.compaction.postCompaction.strategy': 'EDGE_LENGTH',

      'elk.layered.mergeEdges': isDenseGraph ? 'false' : 'true',
      'elk.layered.unnecessaryBendpoints': 'true',
      'elk.layered.feedbackEdges': 'true',

      'elk.separateConnectedComponents': 'true',
      'elk.spacing.componentComponent': String(
        Math.round((isDenseGraph ? 80 : 60) * iconScaleMax)
      ),

      'elk.aspectRatio': isDenseGraph ? '2.0' : '1.6',
    },
    children: rootChildren,
    edges,
  };

  // Declarative layout & styling: global defaults, then each container's own
  // `visual.layout` for its direct children.
  Object.assign(rootNode.layoutOptions!, rootElkOptions(globalLayout));
  applyDeclarativeLayout(rootNode, {
    edges,
    global: globalLayout,
    visualById: collectVisuals(adac),
    warn,
  });

  return rootNode;
}
