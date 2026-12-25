import './assets/style.css'

import { createApp } from 'vue'
import App from './App.vue'
import konvaPlugin from 'vue-konva'

createApp(App).use(konvaPlugin).mount('#app')
