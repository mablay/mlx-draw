<!--
  FirstStartDialog.vue — asks for an image model when a page load finds none
  (@doc docs/frontend/models-dialog.md#first-start). Offers the recommended
  models and the full catalog, and shows the download's progress. While the
  backend does not answer, a small notice says how to start it instead.
-->
<template>
  <div v-if="step === 'offline'" class="offline-notice" role="status">
    <p>
      The backend does not answer. Start it with <code>{{ serveCommand }}</code> in the project
      folder. The app connects by itself.
      <template v-if="overNetwork"
        >If it is running, allow incoming connections for Python in the firewall settings of the
        Mac.</template
      >
    </p>
    <button @click="close">Close</button>
  </div>

  <div
    v-else-if="step !== null"
    class="first-start-overlay"
    role="dialog"
    aria-modal="true"
    aria-labelledby="first-start-title"
  >
    <form class="first-start-card" @submit.prevent="download">
      <template v-if="step === 'installing' && install">
        <h3 id="first-start-title">Installing {{ install.title }}</h3>
        <p>
          You can already paint and import pictures. The model is selected for you when it is ready.
        </p>
        <DownloadProgress :info="install" />
        <div class="actions">
          <button ref="primary" type="button" class="primary" @click="close">
            Continue in the background
          </button>
        </div>
      </template>

      <template v-else>
        <h3 id="first-start-title">Choose an image model</h3>
        <p>
          MLX Draw needs an image model to generate and redraw pictures. It is downloaded once and
          runs on your Mac.
        </p>
        <p v-if="install?.status === 'failed'" class="failed">
          {{ install.title }} could not be installed: {{ install.error }}
        </p>
        <label v-for="model in RECOMMENDED_MODELS" :key="model.id" class="model">
          <input v-model="chosen" type="radio" name="first-start-model" :value="model.id" />
          <span class="text"
            ><strong>{{ model.title }}</strong
            ><small>{{ model.summary }}</small
            ><small class="links"
              ><a
                v-for="link in model.links"
                :key="link.url"
                :href="link.url"
                target="_blank"
                rel="noopener"
                >{{ link.label }} <AppIcon name="action.external-link" :size="11" /></a></small
          ></span>
          <span class="size">{{ gbLabel(model.sizeBytes) }}</span>
        </label>
        <div class="actions">
          <button type="button" class="browse" @click="browseAll">Browse all models</button>
          <button type="button" @click="close">Not now</button>
          <button ref="primary" class="primary" :disabled="installingId !== null">Download</button>
        </div>
      </template>
    </form>
  </div>
</template>

<script setup lang="ts">
import { nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import AppIcon from '@/components/icons/AppIcon.vue'
import DownloadProgress from '@/components/chrome/DownloadProgress.vue'
import { RECOMMENDED_MODELS, useFirstStart } from '@/composables/useFirstStart'
import { gbLabel, useModelsDialog } from '@/composables/useModelsDialog'

const { step, blocking, install, close, browseAll } = useFirstStart()
const { installingId, startInstall } = useModelsDialog()

// A page opened over the network needs a backend that is open to it too.
const overNetwork = !/^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname)
const serveCommand = overNetwork ? 'pnpm serve --host' : 'pnpm serve'

const chosen = ref<string>(RECOMMENDED_MODELS[0]!.id)
const primary = ref<HTMLButtonElement | null>(null)

function download(): void {
  const model = RECOMMENDED_MODELS.find((m) => m.id === chosen.value)
  if (model) void startInstall(model)
}

watch(step, () => void nextTick(() => primary.value?.focus()))

// The hotkey dispatcher stands still while the dialog is open, so Escape
// is handled here.
function onKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Escape' || !blocking.value) return
  event.preventDefault()
  event.stopImmediatePropagation()
  close()
}
onMounted(() => window.addEventListener('keydown', onKeydown, true))
onUnmounted(() => window.removeEventListener('keydown', onKeydown, true))
</script>

<style scoped>
.offline-notice {
  position: fixed;
  top: 24px;
  left: 50%;
  transform: translateX(-50%);
  display: flex;
  align-items: center;
  gap: 16px;
  width: max-content;
  max-width: min(560px, 60vw);
  padding: 10px 14px;
  background: #181818;
  border: 1px solid #2c2c2c;
  border-radius: 8px;
  box-shadow: 0 8px 32px rgba(0, 0, 0, 0.6);
  color: #ddd;
  font-size: 13px;
  line-height: 1.5;
}
.offline-notice p {
  margin: 0;
}
.first-start-overlay {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.55);
  display: flex;
  align-items: center;
  justify-content: center;
  /* Below the Models dialog and the dialogs that ask something. */
  z-index: 27;
}
.first-start-card {
  width: min(500px, 92vw);
  padding: 20px 22px;
  background: #181818;
  border: 1px solid #2c2c2c;
  border-radius: 8px;
  box-shadow: 0 8px 32px rgba(0, 0, 0, 0.6);
  color: #ddd;
}
h3 {
  margin: 0 0 8px 0;
  font-size: 15px;
}
.first-start-card p {
  margin: 0 0 14px 0;
  font-size: 13px;
  line-height: 1.5;
}
.first-start-card .failed {
  color: #ef6f6f;
  overflow-wrap: anywhere;
}
.model {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 10px 12px;
  margin-bottom: 8px;
  border: 1px solid #2c2c2c;
  border-radius: 6px;
  font-size: 13px;
  cursor: pointer;
}
.model:has(input:checked) {
  border-color: #2f5cff;
}
.model input {
  margin: 0;
  accent-color: #2f5cff;
}
.text {
  flex: 1;
}
.text small {
  display: block;
  margin-top: 2px;
  color: #999;
  font-size: 12px;
  line-height: 1.4;
}
.text .links {
  display: flex;
  gap: 12px;
}
.links a {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: #7ab8ff;
  text-decoration: none;
}
.links a:hover {
  text-decoration: underline;
}
.size {
  color: #999;
  font-size: 12px;
  white-space: nowrap;
}
.actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 16px;
}
.actions .browse {
  margin-right: auto;
}
button {
  padding: 6px 14px;
  border-radius: 6px;
  border: 1px solid #2c2c2c;
  background: #222;
  color: #ddd;
  cursor: pointer;
  font: inherit;
  font-size: 13px;
}
button.primary {
  border-color: #2f5cff;
  background: #2f5cff;
  color: #fff;
}
button:disabled {
  opacity: 0.5;
  cursor: default;
}
</style>
