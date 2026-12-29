/** @jsxImportSource ./runtime */
import {page} from './runtime/jsx-runtime';
import {styles} from './styles';

export function render(title: string, link: string) {
  const card = (
    <main id="card">
      <section id="entry">
        <p id="issue"><span id="mark" />FIELD NOTES &nbsp; / &nbsp; 08</p>
        <h1 id="title">{title}</h1>
        <p id="note">Just after sunset, small lights begin to drift above the meadow grass.</p>
        <a id="link" title={title} href={link}>Find the meadow &nbsp; →</a>
      </section>
      <section id="meadow">
        <span id="moon" />
        <span id="star" /><span id="star2" /><span id="star3" />
        <span id="north" /><span id="east" /><span id="south" />
        <span id="tree" /><span id="tree2" />
        <span id="light" /><span id="light2" /><span id="light3" />
      </section>
    </main>
  );
  return page(card, styles);
}
