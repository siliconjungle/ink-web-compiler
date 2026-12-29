import {useState} from 'react';
import {trails, length, climb, type Trail, type Units} from './trails';
import {Mark, Grade, Arrow, Bookmark, Profile} from './icons';
import './guide.css';

function Detail({trail, units, saved, toggle, select, count}: {
  trail:Trail; units:Units; saved:boolean; toggle:()=>void; select:(offset:number)=>void; count:number;
}) {
  return <article className="detail">
    <div className="scenery">
      <img className="hero" src={trail.art} alt={trail.alt}/>
      {count>1 && <div className="arrows">
        <button id="previous" aria-label="Previous trail" onClick={()=>select(-1)}><Arrow back/></button>
        <button id="next" aria-label="Next trail" onClick={()=>select(1)}><Arrow/></button>
      </div>}
    </div>
    <section className="story">
      <div className="place">{trail.area}</div>
      <div className="headline">
        <h1 id="trail">{trail.title}</h1>
        <button id="save" className={saved?'save selected':'save'} aria-pressed={saved} onClick={toggle}>
          <Bookmark active={saved} size={18}/>{saved?'Saved':'Save'}
        </button>
      </div>
      <p id="summary">{trail.summary}</p>
      <dl className="stats">
        <div><dt>Distance</dt><dd id="distance">{length(trail.distance,units)}</dd></div>
        <div><dt>Elevation gain</dt><dd id="climb">{climb(trail.rise,units)}</dd></div>
        <div><dt>Walking time</dt><dd>{trail.time} min</dd></div>
      </dl>
    </section>
  </article>;
}

function Journal({trail,units}:{trail:Trail;units:Units}) {
  const [notes,showNotes]=useState(false);
  return <section className="journal">
    <div className="tabs">
      <button id="profile" className={notes?'':'active'} onClick={()=>showNotes(false)}>Elevation</button>
      <button id="notes" className={notes?'active':''} onClick={()=>showNotes(true)}>Field notes</button>
    </div>
    {notes ? <p id="note">{trail.note}</p> : <div className="profile">
      <Profile trail={trail}/>
      <div className="axis"><span>0 {units}</span><span>{length(trail.distance/2,units)}</span><span>{length(trail.distance,units)}</span></div>
    </div>}
  </section>;
}

export default function Guide() {
  const [chosen,choose]=useState(0);
  const [units,changeUnits]=useState<Units>('km');
  const [saved,save]=useState<string[]>(['falls']);
  const [onlySaved,filter]=useState(false);
  const current=trails[chosen]!;
  const shown=trails.filter(t=>!onlySaved||saved.includes(t.id));
  function toggle() {
    if (!saved.includes(current.id)) {
      save([...saved,current.id]);
      return;
    }
    if (onlySaved && shown.length>1) go(1);
    save(saved.filter(i=>i!==current.id));
  }
  function go(offset:number) {
    const n=shown.length;
    if (!n) return;
    const pos=shown.findIndex(t=>t.id===current.id);
    const dest=shown[(Math.max(pos,0)+offset+n)%n]!;
    choose(trails.findIndex(t=>t.id===dest.id));
  }
  function switchList(filtered:boolean) {
    filter(filtered);
    if (filtered && saved.length && !saved.includes(current.id))
      choose(trails.findIndex(t=>saved.includes(t.id)));
  }
  return <div className="app">
    <header>
      <div className="bar">
        <div className="brand"><Mark/>Waymark</div>
        <nav>
          <button id="all" className={onlySaved?'':'active'} onClick={()=>switchList(false)}>Field guide</button>
          <button id="saved" className={onlySaved?'active':''} onClick={()=>switchList(true)}>
            Saved<span className="count">{saved.length}</span>
          </button>
        </nav>
        <div className="units">
          {(['km','mi'] as const).map(unit=><button key={unit} id={unit} aria-pressed={unit===units}
            className={unit===units?'current':''} onClick={()=>changeUnits(unit)}>{unit}</button>)}
        </div>
      </div>
    </header>
    <main>
      <Detail trail={current} saved={saved.includes(current.id)} units={units} toggle={toggle} select={go} count={shown.length}/>
      <aside>
        <div className="heading"><h2>{onlySaved?'Saved trails':'Trail index'}</h2><span>{shown.length} {shown.length===1?'trail':'trails'}</span></div>
        <div id="routes">
          {shown.map(t=><button className={'route'+(current.id===t.id?' chosen':'')} key={t.id}
            aria-pressed={t.id===current.id} id={'pick-'+t.id} onClick={()=>choose(trails.findIndex(i=>i.id===t.id))}>
            <img src={t.art} alt=""/>
            <span className="route-info">
              <span className="route-name">{t.title}</span>
              <span className="line"><span>{length(t.distance,units)}</span><span className="dot">·</span><Grade grade={t.grade}/></span>
            </span>
            {saved.includes(t.id)&&<Bookmark active size={17}/>}
          </button>)}
          {!shown.length&&<div className="empty">
            <p>Save a trail to find it here on your next visit to this list.</p>
            <button id="browse" onClick={()=>switchList(false)}>Browse trails</button>
          </div>}
        </div>
        <Journal trail={current} units={units}/>
      </aside>
    </main>
  </div>;
}
