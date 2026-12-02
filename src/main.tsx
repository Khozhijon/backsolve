import { render } from 'preact';
import { App } from './ui/App';
import './ui/styles.css';

const root = document.getElementById('app');
if (root) {
  const params = new URLSearchParams(location.search);
  if (import.meta.env.DEV && params.has('eval')) {
    // The eval runner exists only in `npm run dev`; the production bundle drops this branch.
    void import('./ui/EvalView').then(({ EvalView }) => render(<EvalView />, root));
  } else if (params.has('health')) {
    void import('./ui/HealthView').then(({ HealthView }) => render(<HealthView />, root));
  } else {
    render(<App />, root);
  }
}
