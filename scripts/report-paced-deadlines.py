#!/usr/bin/env python3
"""Separate measurement completeness from zero-miss qualification."""
import json,re,sys
from pathlib import Path
root=Path(sys.argv[1])
cases={(r,f,n) for r in (44100,48000) for f in (32,64,128,256) for n in (1,4,6,8)}
control_cases={(r,f) for r in (44100,48000) for f in (32,64,128,256)}
def unique_add(out,key,value):
    if key in out: raise ValueError(f"duplicate {key}")
    out[key]=value
def parse_stress(path):
    results={}
    hashes={}
    pending=[]
    for line in path.read_text().splitlines():
        p=re.fullmatch(r"PCM (\d+) (\d+) ([0-9a-f]{16})",line)
        if p:
            pending.append((int(p[1]),int(p[2]),p[3]))
        m=re.fullmatch(r"STRESS (\d+) Hz (\d+) instances / (\d+) frames: mean ([\d.]+) us, peak ([\d.]+) us, deadline ([\d.]+) us, CPU misses (\d+)/4096, wall misses (\d+)/4096, wall peak ([\d.]+) us \(excludes PCM verification\)",line)
        if m:
            r,n,f=map(int,m.groups()[:3])
            if len(pending)!=1 or pending[0][:2]!=(r,n):raise ValueError("unmatched PCM hash")
            key=(r,f,n)
            unique_add(hashes,key,pending.pop()[2])
            unique_add(results,key,dict(cpu_misses=int(m[7]),wall_misses=int(m[8]),cpu_mean_us=float(m[4]),cpu_max_us=float(m[5]),deadline_us=float(m[6]),wall_max_us=float(m[9])))
    if pending or set(results)!=cases:raise ValueError("incomplete stress matrix")
    return results,hashes
def parse_paced(path):
    out={}
    for line in path.read_text().splitlines():
        m=re.fullmatch(r"PACED (\d+) (\d+) (\d+) wakeP99=([\d.]+) wakeMax=([\d.]+) wakeMisses=(\d+) completionP99=([\d.]+) completionMax=([\d.]+) completionMisses=(\d+)/4096",line)
        if m:
            unique_add(out,tuple(map(int,m.groups()[:3])),dict(wake_p99_us=float(m[4]),wake_max_us=float(m[5]),wake_misses=int(m[6]),completion_p99_us=float(m[7]),completion_max_us=float(m[8]),completion_misses=int(m[9])))
    if set(out)!=cases:raise ValueError("incomplete paced matrix")
    return out
def parse_control(path):
    out={}
    for line in path.read_text().splitlines():
        m=re.fullmatch(r"CONTROL (\d+) (\d+) cpuMisses=(\d+) wallMisses=(\d+) wakeMisses=(\d+) completionMisses=(\d+)/4096 cpuMax=([\d.]+) wallMax=([\d.]+) wakeMax=([\d.]+) completionMax=([\d.]+) checksum=([\d.]+)",line)
        if m:
            if abs(float(m[11])-.2)>1e-7:raise ValueError("invalid control checksum")
            unique_add(out,(int(m[1]),int(m[2])),dict(cpu_misses=int(m[3]),wall_misses=int(m[4]),wake_misses=int(m[5]),completion_misses=int(m[6]),cpu_max_us=float(m[7]),wall_max_us=float(m[8]),wake_max_us=float(m[9]),completion_max_us=float(m[10])))
    if set(out)!=control_cases:raise ValueError("incomplete control matrix")
    return out
burst,bh=parse_stress(root/"burst.txt")
paced,ph=parse_stress(root/"paced.txt")
schedule=parse_paced(root/"paced.txt")
before=parse_control(root/"control-before.txt")
after=parse_control(root/"control-after.txt")
if bh!=ph:raise ValueError("paced computation changed the fixture PCM")
rows=[]
for r,f,n in sorted(cases):
    k=(r,f,n); c=(r,f)
    control_clean=all(not any(v for name,v in d[c].items() if name.endswith("_misses")) for d in (before,after))
    cpu_clean=not burst[k]["cpu_misses"] and not paced[k]["cpu_misses"]
    wall_clean=not burst[k]["wall_misses"] and not paced[k]["wall_misses"]
    release_clean=not schedule[k]["wake_misses"] and not schedule[k]["completion_misses"]
    rows.append(dict(rate=r,frames=f,instances=n,pcm_hash=bh[k],burst=burst[k],paced={**paced[k],**schedule[k]},controls_clean=control_clean,cpu_clean=cpu_clean,wall_clean=wall_clean,deadline_qualified=control_clean and cpu_clean and wall_clean and release_clean))
result=dict(revision=(root/"revision.txt").read_text().strip(),runner=(root/"host.txt").read_text(),measurement_complete=True,qualified=all(x["deadline_qualified"] for x in rows),cases=rows,control_before=[dict(rate=k[0],frames=k[1],**v) for k,v in sorted(before.items())],control_after=[dict(rate=k[0],frames=k[1],**v) for k,v in sorted(after.items())])
(root/"qualification.json").write_text(json.dumps(result,indent=2)+"\n")
print("NATIVE_DEADLINE_REPORT",json.dumps(result, separators=(",",":")))
# The upload job can preserve a complete red result. Acceptance explicitly fails.
sys.exit(0 if result["qualified"] else 3)
