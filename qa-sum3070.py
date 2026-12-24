rows=[l.split() for l in open("C:/probes.log") if len(l.split())==2]; ok=sorted(int(a) for a,b in rows if b=="ok"); n=len(ok); q=lambda p: ok[min(n-1,int(n*p))] if n else None
print("PROBES total",len(rows),"ok",n,"timeout",sum(b=="timeout" for a,b in rows),"error",sum(b=="error" for a,b in rows),"| ms median",q(.5),"p90",q(.9),"p99",q(.99),"max",ok[-1] if ok else None)
