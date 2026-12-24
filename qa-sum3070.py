import re, collections
g=collections.defaultdict(list)
for l in open("C:/probes.log"):
    m=re.match(r'(\d+) (\w+) limit=(\S+) by=(\S+) lag=(-?\d+) missing=(\S+) answer=(.*)',l)
    if m: g[(m[4],m[6])].append((int(m[1]),m[2],int(m[5]),m[7]))
for k,v in sorted(g.items(),key=lambda x:-len(x[1])):
    if not k[0].startswith("host"): continue
    v.sort(); print("PROBES by",k[0],"missing",k[1],"n",len(v),"| ms",[a for a,_,_,_ in v][:24],"| lag",[c for _,_,c,_ in v][:24],"|",collections.Counter(o for _,o,_,_ in v),"| empty answers",sum(x[3]=='""' for x in v))
