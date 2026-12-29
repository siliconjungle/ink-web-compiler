export function Mark() {
  return <svg width="39" height="39" viewBox="0 0 40 40" aria-hidden="true">
    <circle cx="20" cy="20" r="19" fill="#184d42" />
    <circle cx="27" cy="12" r="4" fill="#f5a15b"/>
    <path d="M4 27 16 9 23 21 28 16 36 28 25 27 28 23 25 24 21 27 17 21 13 27Z" fill="#fff9e7"/>
    <path d="M11 30Q17 27 23 30L31 29Q26 33 20 32Z" fill="#fff9e7"/>
  </svg>;
}

export function Bookmark({active=false, size=19}) {
  return <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
    <path d="M6 3h12q1 0 1 1v17l-7-4.5L5 21V4q0-1 1-1Z"
      stroke="#205b4b" strokeWidth="1.8" strokeLinejoin="round" fill={active?'#205b4b':'none'}/>
  </svg>;
}

export function Arrow({back=false}) {
  return <svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true">
    <path fill="none" stroke="#19473d" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"
      d={back?'M20 12H5M12 5L5 12l7 7':'M4 12h15M12 5l7 7-7 7'}/>
  </svg>;
}

export function Grade({grade}) {
  const count=grade==='Hard'?3:grade==='Easy'?1:2;
  const color=count===1?'#40825b':count===3?'#be603c':'#c77829';
  return <span className="grade">
    <svg width="16" height="14" viewBox="0 0 16 14" aria-hidden="true">
      {[0,1,2].map(i=><rect key={i} x={1+i*5} y={8-i*3} width="3.5" height={5+i*3} rx="1" fill={i<count?color:'#d7d7c9'}/>)}
    </svg>
    {grade}
  </span>;
}

export function Profile({trail}) {
  return <svg className="chart" width="400" height="110" viewBox="0 0 400 110" preserveAspectRatio="none" aria-label={trail.title+' elevation profile'}>
    <defs><linearGradient id="shade" x1="0" x2="0" y1="0" y2="1">
      <stop offset="0%" stopColor={trail.color} stopOpacity=".46"/>
      <stop offset="100%" stopColor={trail.color} stopOpacity=".06"/>
    </linearGradient></defs>
    {[26,62,98].map(y=><path key={y} d={`M0 ${y}h400`} stroke="#d2d7ca" strokeDasharray="4 5" fill="none" />)}
    <path d={trail.profile+' V110 H0Z'} fill="url(#shade)"/>
    <path d={trail.profile} stroke={trail.color} fill="none" strokeWidth="2.8" strokeLinejoin="round" strokeLinecap="round"/>
  </svg>;
}
