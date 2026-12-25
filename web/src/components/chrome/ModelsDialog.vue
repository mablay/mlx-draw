<!--
  ModelsDialog.vue — near-fullscreen Models dialog (@doc docs/frontend/models-dialog.md).
  Single scrollable modal under a fixed header: total
  disk usage, then four sections — features (opt-in, each enabled here or
  all at once), core models (auto-managed, status from the backend's
  startup bootstrapper), local models (models-root
  entries are read-only, HF-cache entries deletable), and the remote
  catalog (Details expands the verification response; Install runs the
  verify → size-confirm → install flow). Both the Generation panel's
  "Models…" button and the Setup Check "Open Models" action open it.
-->
<template>
  <div v-if="dialog.open.value" class="models-overlay" role="dialog" aria-modal="true">
    <div class="models-card">
      <header class="models-head">
        <h2>Models</h2>
        <span class="disk">{{ diskLine }}</span>
        <button class="close" title="Close" aria-label="Close" @click="dialog.closeModels()">
          <AppIcon name="action.close" :size="16" />
        </button>
      </header>

      <div class="models-body">
        <section v-if="features.length > 0">
          <div class="section-head">
            <h3>Features</h3>
            <button
              v-if="notEnabled.length > 0"
              class="action"
              :disabled="enabling"
              @click="enable(notEnabled.map((f) => f.key))"
            >
              Enable all ({{ gbLabel(notEnabledBytes) }})
            </button>
          </div>
          <div v-for="feature in features" :key="feature.key" class="feature">
            <div class="row" :class="`st-${feature.status}`">
              <span class="glyph"
                ><AppIcon
                  :name="STATUS_ICONS[feature.status]"
                  :size="14"
                  :spin="feature.status === 'downloading'"
              /></span>
              <span class="label"
                >{{ feature.label }}<small>{{ feature.summary }}</small></span
              >
              <span class="size">{{ gbLabel(feature.download_bytes) }}</span>
              <span v-if="feature.status === 'ready'" class="badge">enabled</span>
              <DownloadProgress
                v-else-if="feature.status === 'downloading'"
                class="feature-progress"
                :info="feature"
              />
              <button v-else class="action" :disabled="enabling" @click="enable([feature.key])">
                {{ feature.status === 'failed' ? 'Try again' : 'Enable' }}
              </button>
            </div>
            <div v-if="feature.status === 'failed'" class="asset-error">{{ feature.error }}</div>
          </div>
          <div class="section-note">
            Enabling a feature downloads the model it needs, once. The app works without them.
          </div>
        </section>

        <section>
          <h3>Core models</h3>
          <div
            v-for="asset in assetRows"
            :key="asset.key"
            class="row"
            :class="`st-${asset.status}`"
          >
            <span class="glyph"
              ><AppIcon :name="asset.icon" :size="14" :spin="asset.status === 'downloading'"
            /></span>
            <span class="label">{{ asset.label }}</span>
            <span class="size">{{ asset.size }}</span>
          </div>
          <div v-for="asset in failedRows" :key="asset.key + '-error'" class="asset-error">
            {{ asset.label }}: {{ asset.error }}
          </div>
          <div class="section-note">
            Core models download automatically at backend startup; a failed one retries on the next
            backend start.
          </div>
        </section>

        <section>
          <h3>Local models</h3>
          <div v-if="install" class="feature">
            <div class="row" :class="`st-${install.status}`">
              <span class="glyph"
                ><AppIcon
                  :name="STATUS_ICONS[install.status]"
                  :size="14"
                  :spin="install.status === 'downloading'"
              /></span>
              <span class="label">{{ install.title }}</span>
              <DownloadProgress
                v-if="install.status === 'downloading'"
                class="feature-progress"
                :info="install"
              />
              <span v-else class="badge">not installed</span>
            </div>
            <div v-if="install.status === 'failed'" class="asset-error">{{ install.error }}</div>
          </div>
          <div v-else-if="localModels.length === 0" class="section-note">No models installed.</div>
          <div v-for="model in localModels" :key="model.value" class="row">
            <span class="label">{{ model.label }}</span>
            <span class="meta">{{ archLabel(model.architecture) }}</span>
            <span class="size">{{ gbLabel(model.sizeBytes) }}</span>
            <span v-if="model.source === 'models_root'" class="badge">models root · read-only</span>
            <button
              v-else
              class="action delete"
              :disabled="dialog.deletingId.value !== null"
              @click="dialog.deleteLocal(model.value, model.label)"
            >
              {{ dialog.deletingId.value === model.value ? 'Deleting…' : 'Delete' }}
            </button>
          </div>
        </section>

        <section>
          <div class="section-head">
            <h3>Remote catalog</h3>
            <div class="catalog-tools">
              <input
                v-model="dialog.searchInput.value"
                class="catalog-search"
                type="search"
                placeholder="Search Hugging Face…"
                aria-label="Search the remote catalog"
                @input="dialog.onSearchInput()"
                @keydown.enter.prevent="dialog.commitSearch()"
                @keydown.escape.prevent="dialog.clearSearch()"
              />
              <button class="action" :disabled="refreshing" @click="onRefreshCatalog">
                Refresh
              </button>
            </div>
          </div>
          <div v-if="catalogError !== null" class="section-note">{{ catalogError }}</div>
          <div v-else-if="catalogCandidates.length === 0" class="section-note">
            No uninstalled catalog entries.
          </div>
          <table v-else class="catalog-table">
            <thead>
              <tr>
                <th class="col-model">Model</th>
                <th class="num" title="Hugging Face downloads last month, at listing time">
                  Downloads
                </th>
                <th class="num">Size</th>
                <th class="col-actions" aria-label="Actions"></th>
              </tr>
            </thead>
            <tbody>
              <template v-for="entry in catalogCandidates" :key="entry.id">
                <tr>
                  <td class="col-model">
                    <div class="model-title">{{ entry.title }}</div>
                    <span
                      v-if="entry.flagged.length > 0"
                      class="flagged"
                      :title="entry.flagged.join(', ')"
                    >
                      <AppIcon name="state.warning" :size="12" class="inline-icon" />
                      {{ entry.flagged.join(', ') }}
                    </span>
                  </td>
                  <td class="num" :title="downloadsTitle(entry)">
                    {{ downloadsLabel(entry.downloads) }}
                  </td>
                  <td class="num">{{ gbLabel(sizeFor(entry)) }}</td>
                  <td class="col-actions">
                    <button class="action" @click="dialog.toggleDetails(entry.id)">
                      {{ dialog.expandedIds.has(entry.id) ? 'Hide details' : 'Details' }}
                    </button>
                    <button
                      class="action install"
                      :disabled="dialog.installingId.value !== null"
                      @click="onInstall(entry)"
                    >
                      {{ dialog.installingId.value === entry.id ? 'Installing…' : 'Install' }}
                    </button>
                  </td>
                </tr>
                <tr v-if="dialog.expandedIds.has(entry.id)">
                  <td colspan="4" class="detail">
                    <template v-if="detailFor(entry)">
                      <div>Architecture: {{ detailFor(entry)!.architecture }}</div>
                      <div>
                        Embedded LoRA keys: {{ detailFor(entry)!.embedded_lora_keys }}, embedding
                        keys:
                        {{ detailFor(entry)!.embedded_embedding_keys }}
                      </div>
                      <div>
                        Layout: {{ detailFor(entry)!.layout }} · repo:
                        {{ detailFor(entry)!.repo_id }}
                      </div>
                      <div v-if="hfLinkFor(entry)">
                        <a class="hf-link" :href="hfLinkFor(entry)!" target="_blank" rel="noopener">
                          Hugging Face page
                          <AppIcon name="action.external-link" :size="12" class="inline-icon" />
                        </a>
                      </div>
                    </template>
                    <template v-else-if="detailErrorFor(entry)">
                      <div class="detail-error">
                        Verification failed: {{ detailErrorFor(entry) }}
                      </div>
                      <div>
                        Repo: {{ entry.repo_id }}
                        <a
                          v-if="hfLinkFor(entry)"
                          class="hf-link"
                          :href="hfLinkFor(entry)!"
                          target="_blank"
                          rel="noopener"
                        >
                          Hugging Face page
                          <AppIcon name="action.external-link" :size="12" class="inline-icon" />
                        </a>
                      </div>
                    </template>
                    <template v-else>Verifying…</template>
                  </td>
                </tr>
              </template>
            </tbody>
          </table>
          <div v-if="showLoadMore" class="load-more-row">
            <button
              class="action"
              :disabled="dialog.loadingMore.value"
              @click="dialog.onLoadMore()"
            >
              {{ dialog.loadingMore.value ? 'Loading…' : 'Load more' }}
            </button>
          </div>
        </section>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import AppIcon from '@/components/icons/AppIcon.vue'
import DownloadProgress from './DownloadProgress.vue'
import { useFeatures } from '@/composables/useFeatures'
import type { IconName } from '@/components/icons/iconRegistry'
import { useCheckpoints, type CheckpointArch } from '@/composables/useCheckpoints'
import { SUPPORT_ASSET_LABELS, gbLabel, useModelsDialog } from '@/composables/useModelsDialog'
import type { CatalogEntry, DiskUsageInfo, VerificationInfo } from '@/backend/base'
import type { SupportAssetKey, SupportAssetState } from '@/backend/base'

const { localModels, catalogCandidates, catalogError, catalogNextCursor, modelsInfo } =
  useCheckpoints()
const dialog = useModelsDialog()

const refreshing = ref(false)
async function onRefreshCatalog(): Promise<void> {
  refreshing.value = true
  try {
    await dialog.refresh()
  } finally {
    refreshing.value = false
  }
}

/** Load more is visible only when a next page exists and none is loading. */
const showLoadMore = computed(
  () => catalogNextCursor.value !== null && !dialog.searching.value && !dialog.loadingMore.value,
)

async function onInstall(entry: CatalogEntry): Promise<void> {
  await dialog.installCandidate(entry)
}

const STATUS_ICONS: Record<SupportAssetState | 'unknown', IconName> = {
  ready: 'state.ok',
  downloading: 'state.busy',
  failed: 'state.error',
  missing: 'state.missing',
  unknown: 'state.unknown',
}

interface AssetRow {
  key: string
  label: string
  status: SupportAssetState | 'unknown'
  icon: IconName
  size: string
  error: string | null
}

/** The running install, or the last one that failed. */
const install = computed(() => modelsInfo.value?.install ?? null)

const { features, notEnabled, enabling, enable } = useFeatures()
const notEnabledBytes = computed(() =>
  notEnabled.value.reduce((sum, f) => sum + f.download_bytes, 0),
)
/** Assets that have a row of their own as a feature. */
const featureAssets = computed(() => new Set<string>(features.value.map((f) => f.asset)))

const assetRows = computed<AssetRow[]>(() =>
  Object.entries(SUPPORT_ASSET_LABELS)
    .filter(([key]) => !featureAssets.value.has(key))
    .map(([key, label]) => {
      const asset = modelsInfo.value?.support_assets[key as SupportAssetKey]
      const status = asset?.status ?? 'unknown'
      return {
        key,
        label,
        status,
        icon: STATUS_ICONS[status],
        size: asset ? gbLabel(asset.size_bytes) : 'unknown',
        error: asset?.error ?? null,
      }
    }),
)

const failedRows = computed(() => assetRows.value.filter((a) => a.status === 'failed'))

/** Verification detail of an expanded entry, or null while it is fetching. */
function detailFor(entry: CatalogEntry): VerificationInfo | null {
  return dialog.detailCache.get(entry.id) ?? null
}

/**
 * Row size: the verification response's byte count once Details has run
 * (the listing only carries sizes for bundled entries; a verified size
 * fills in the row right where the check succeeded), else the listing's
 * own value.
 */
function sizeFor(entry: CatalogEntry): number | null {
  return dialog.detailCache.get(entry.id)?.size_bytes ?? entry.size_bytes
}

/** Verification error of an expanded entry, if any; re-expanding retries. */
function detailErrorFor(entry: CatalogEntry): string | null {
  return dialog.detailErrors.get(entry.id) ?? null
}

/**
 * Hugging Face model page of an expanded entry, derived from the listing
 * entry's repo id. Available without verification.
 */
function hfLinkFor(entry: CatalogEntry): string | null {
  if (entry.repo_id.length === 0) return null
  return `https://huggingface.co/${entry.repo_id}`
}

const diskLine = computed(() => {
  const usage: DiskUsageInfo | undefined = modelsInfo.value?.disk_usage
  if (!usage) return 'disk usage unknown'
  return `${gbLabel(usage.total_bytes)} used (checkpoints ${gbLabel(usage.checkpoints_bytes)}, support ${gbLabel(usage.support_bytes)})`
})

function archLabel(arch: CheckpointArch): string {
  if (arch === 'sdxl') return 'SDXL'
  return 'unknown'
}

/**
 * Catalog popularity column: the Hub's last-month download count from the
 * listing. Compact form ("12.3k"); an em dash when unknown (bundled
 * snapshot entries carry no count).
 */
function downloadsLabel(downloads: number | null): string {
  if (downloads === null) return '—'
  if (downloads >= 1_000_000) return `${(downloads / 1_000_000).toFixed(1)}M`
  if (downloads >= 1_000) return `${(downloads / 1_000).toFixed(1)}k`
  return String(downloads)
}

function downloadsTitle(entry: CatalogEntry): string {
  return entry.downloads === null ? 'no download count' : 'downloads last month'
}

// Fetch the verification detail once per entry when its Details expansion
// opens; the template renders it from the reactive cache.
watch(
  () => Array.from(dialog.expandedIds),
  (ids) => {
    for (const id of ids) {
      if (!dialog.detailCache.has(id)) void dialog.detailsFor(id)
    }
  },
)
</script>

<style scoped>
.models-overlay {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.55);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 28;
}
.models-card {
  width: min(860px, 94vw);
  height: min(85vh, 720px);
  display: flex;
  flex-direction: column;
  background: #181818;
  border: 1px solid #2c2c2c;
  border-radius: 8px;
  box-shadow: 0 8px 32px rgba(0, 0, 0, 0.6);
  color: #ddd;
  font-size: 12px;
  overflow: hidden;
}
.models-head {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 10px 14px;
  border-bottom: 1px solid #2c2c2c;
  background: #181818;
}
.models-head h2 {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: #aaa;
}
.disk {
  flex: 1;
  color: #888;
  font-size: 11px;
}
.inline-icon {
  display: inline-block;
  vertical-align: -1px;
}
.close {
  background: transparent;
  border: none;
  color: #ddd;
  cursor: pointer;
  display: flex;
  padding: 2px;
}
.models-body {
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 16px;
  padding: 12px 14px;
}
section h3 {
  margin: 0 0 6px 0;
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: #888;
}
.section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.section-head h3 {
  margin: 0;
}
.catalog-tools {
  display: flex;
  align-items: center;
  gap: 8px;
}
.catalog-search {
  background: #1a1a1a;
  border: 1px solid #2c2c2c;
  border-radius: 4px;
  color: #ddd;
  padding: 2px 8px;
  font: inherit;
  width: 180px;
}
.catalog-search::placeholder {
  color: #666;
}
.catalog-search:focus {
  outline: none;
  border-color: #4a4a4a;
}
.load-more-row {
  display: flex;
  justify-content: center;
  padding: 8px 0 2px 0;
}
.catalog-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}
.catalog-table th {
  text-align: left;
  font-size: 10px;
  font-weight: 600;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: #888;
  padding: 2px 8px 6px 0;
  border-bottom: 1px solid #2c2c2c;
}
.catalog-table td {
  padding: 5px 8px 5px 0;
  border-bottom: 1px solid #232323;
  vertical-align: top;
}
.catalog-table tr:last-child td {
  border-bottom: none;
}
.catalog-table td.col-model {
  width: 58%;
  max-width: 0;
}
.catalog-table .num {
  text-align: right;
  color: #888;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.catalog-table td.col-actions {
  text-align: right;
  white-space: nowrap;
}
.catalog-table td.col-actions .action {
  margin-left: 6px;
}
.model-title {
  color: #ddd;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.catalog-table .flagged {
  display: block;
  font-size: 10px;
}
.hf-link {
  color: #7ab8ff;
  text-decoration: none;
}
.hf-link:hover {
  text-decoration: underline;
}
.section-note {
  color: #888;
  font-size: 11px;
  line-height: 1.4;
  margin-top: 4px;
}
.row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 4px 0;
  border-bottom: 1px solid #232323;
}
.row:last-child {
  border-bottom: none;
}
.feature + .feature {
  border-top: 1px solid #232323;
}
.feature small {
  display: block;
  color: #888;
  font-size: 11px;
}
.feature-progress {
  width: 140px;
}
.glyph {
  display: flex;
  width: 14px;
  justify-content: center;
}
.st-ready .glyph {
  color: #6fce6f;
}
.st-downloading .glyph {
  color: #ffb44f;
}
.st-failed .glyph {
  color: #ef6f6f;
}
.st-missing .glyph,
.st-unknown .glyph {
  color: #888;
}
.label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.meta {
  color: #888;
  white-space: nowrap;
}
.size {
  color: #888;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.badge {
  color: #888;
  border: 1px solid #2c2c2c;
  border-radius: 4px;
  padding: 1px 6px;
  font-size: 10px;
  white-space: nowrap;
}
.flagged {
  color: #ffb44f;
  font-size: 11px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.action {
  background: #1a1a1a;
  border: 1px solid #2c2c2c;
  border-radius: 4px;
  color: #ddd;
  padding: 2px 8px;
  font: inherit;
  cursor: pointer;
  white-space: nowrap;
}
.action:disabled {
  opacity: 0.5;
  cursor: progress;
}
.action.delete {
  border-color: #5a2a2a;
  color: #ff9f9f;
}
.action.install {
  min-width: 64px;
}
.asset-error {
  color: #ef6f6f;
  font-size: 11px;
  line-height: 1.4;
  margin-top: 4px;
}
.detail-error {
  color: #ef6f6f;
  line-height: 1.4;
}
.detail-error + div {
  margin-top: 2px;
}
td.detail {
  color: #999;
  font-size: 11px;
  line-height: 1.5;
  padding: 4px 8px 8px 22px;
  border-bottom: 1px solid #232323;
}
</style>
