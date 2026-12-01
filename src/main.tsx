import { render } from 'preact';
import { App } from './ui/App';
import './ui/styles.css';

const root = document.getElementById('app');
if (root) {
  // The eval runner exists only in `npm run dev`; the production bundle drops this branch.
  if (import.meta.env.DEV && new URLSearchParams(location.search).has('eval')) {
    void import('./ui/EvalView').then(({ EvalView }) => render(<EvalView />, root));
  } else {
    render(<App />, root);
  }
}
