import { PIPELINE_VERSION } from '../version';

export function App() {
  return (
    <main class="page">
      <header class="top">
        <span class="brand">▣ Backsolve</span>
      </header>
      <section class="hero">
        <h1>The math audit for pitch decks.</h1>
        <p>Every number traced to its slide. Every formula recomputed.</p>
      </section>
      <footer class="foot">pipeline {PIPELINE_VERSION}</footer>
    </main>
  );
}
