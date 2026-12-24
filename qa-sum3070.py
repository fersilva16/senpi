import re, collections
g=collections.defaultdict(list)
for l in open("C:/probes.log"):
    m=re.match(r"(\d+) (\w+) limit=(\S+) by=(\S+)",l)
    if m: g[(m[3],m[4])].append((int(m[1]),m[2]))
n=sum(map(len,g.values())); print("PROBES total",n,"timeout",sum(o=="timeout" for v in g.values() for _,o in v))
for k,v in sorted(g.items(),key=lambda x:-len(x[1])):
    ok=sorted(a for a,o in v if o=="ok"); to=sorted(a for a,o in v if o=="timeout"); print("PROBES limit",k[0],"by",k[1],"| ok",len(ok),"median",ok[len(ok)//2] if ok else None,"max",ok[-1] if ok else None,"| timeout",len(to),"at",(to[0],to[-1]) if to else None)
