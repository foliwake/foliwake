import DefaultTheme from 'vitepress/theme';
import { useRoute } from 'vitepress';
import mediumZoom from 'medium-zoom';
import { h, nextTick, onMounted, watch } from 'vue';
import Diagram from './Diagram.vue';
import './custom.css';

// Images in the article body open full screen on click (diagrams are often too dense to read inline).
// Esc, a second click or scrolling closes them. Icons and the logo in the navigation are not affected.
const ZOOMABLE_IMAGES = '.vp-doc img';

let zoom = null;

function attachZoom() {
  zoom?.detach();
  zoom = mediumZoom(ZOOMABLE_IMAGES, { background: 'var(--vp-c-bg)', margin: 24 });
}

// One line above the navigation on every page: Foliwake is an early beta.
function BetaBanner() {
  return h('div', { class: 'fw-beta-banner', role: 'note' }, [
    h('strong', 'Early beta.'),
    ' ',
    h('span', { class: 'fw-beta-long' }, 'Foliwake changes often and may break between versions. '),
    'Not for production yet. ',
    h('a', { href: '/reference/status' }, 'Status'),
    h('span', { class: 'fw-beta-long' }, [' · ', h('a', { href: '/reference/limitations' }, 'Limitations')]),
  ]);
}

export default {
  extends: DefaultTheme,
  Layout() {
    return h(DefaultTheme.Layout, null, { 'layout-top': BetaBanner });
  },
  enhanceApp({ app }) {
    app.component('Diagram', Diagram);
  },
  setup() {
    const route = useRoute();
    onMounted(attachZoom);
    // VitePress swaps pages without a reload: attach again to the new page's images.
    watch(
      () => route.path,
      () => nextTick(attachZoom),
    );
  },
};
