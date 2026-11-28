"""Read/patch worksheet cells while preserving the rest of an XLSX package."""
import json, sys, zipfile, xml.etree.ElementTree as ET, os, tempfile, hashlib
NS='http://schemas.openxmlformats.org/spreadsheetml/2006/main'
REL='http://schemas.openxmlformats.org/package/2006/relationships'
def tag(name): return '{'+NS+'}'+name
def colnum(ref):
    n=0
    for c in ref:
        if not c.isalpha(): break
        n=n*26+ord(c.upper())-64
    return n
def letters(n):
    s=''
    while n: n,r=divmod(n-1,26);s=chr(65+r)+s
    return s
def execute(p):
    file=p['path']
    with open(file,'rb') as f: original=f.read()
    signature=hashlib.sha256(original).hexdigest()
    if p.get('expectedSignature') and p['expectedSignature']!=signature: raise ValueError('Excel 在同步期间被修改，稍后将重新读取')
    with zipfile.ZipFile(file) as z:
        content={i.filename:z.read(i.filename) for i in z.infolist()}; infos=z.infolist()
    wb=ET.fromstring(content['xl/workbook.xml']); first=wb.find(tag('sheets'))[0]
    rid=first.attrib['{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id']
    rels=ET.fromstring(content['xl/_rels/workbook.xml.rels'])
    target=next(r.attrib['Target'] for r in rels if r.attrib['Id']==rid)
    sheetname=target.lstrip('/') if target.startswith('/') else 'xl/'+target
    shared=[]
    if 'xl/sharedStrings.xml' in content:
        shared=[''.join(n.itertext()) for n in ET.fromstring(content['xl/sharedStrings.xml'])]
    import io
    for _, pair in ET.iterparse(io.BytesIO(content[sheetname]), events=['start-ns']):
        try: ET.register_namespace(*pair)
        except ValueError: pass
    sheet=ET.fromstring(content[sheetname]); data=sheet.find(tag('sheetData'))
    def value(c):
        v=c.find(tag('v'))
        if c.attrib.get('t')=='inlineStr': return ''.join(c.find(tag('is')).itertext()) if c.find(tag('is')) is not None else ''
        if c.attrib.get('t')=='s': return shared[int(v.text)] if v is not None and v.text else ''
        return v.text or '' if v is not None else ''
    matrix=[]
    for r in data:
        cells={colnum(c.attrib.get('r','')):value(c) for c in r}
        matrix.append((r,[cells.get(i,'') for i in range(1,max(cells.keys(),default=0)+1)]))
    if not matrix: raise ValueError('Excel 没有表头')
    headers=[s.strip() for s in matrix[0][1]]
    if not all(h in headers for h in ['商户名称','平台展示电话']): raise ValueError('Excel 缺少商户名称或平台展示电话列')
    entries=[(element,{h:v[i] if i<len(v) else '' for i,h in enumerate(headers) if h}) for element,v in matrix[1:] if any(v)]
    rows=[row for _,row in entries]
    if p.get('mode')!='write': return {'rows':rows,'columns':headers,'signature':signature}
    def put(row, index, text):
        address=letters(index)+row.attrib['r']; cell=next((c for c in row if c.attrib.get('r')==address),None)
        if cell is not None and cell.find(tag('f')) is not None: return
        if cell is None: cell=ET.SubElement(row,tag('c'),{'r':address})
        for child in list(cell): cell.remove(child)
        cell.set('t','inlineStr');t=ET.SubElement(ET.SubElement(cell,tag('is')),tag('t'));t.text=str(text or '');t.set('{http://www.w3.org/XML/1998/namespace}space','preserve')
        row[:]=sorted(row,key=lambda c:colnum(c.attrib.get('r','')))
    for h in p['columns']:
        if h not in headers: headers.append(h);put(matrix[0][0],len(headers),h)
    if '_CCR记录ID' in headers:
        index=headers.index('_CCR记录ID')+1
        cols=sheet.find(tag('cols'))
        if cols is None:
            cols=ET.Element(tag('cols'));sheet.insert(list(sheet).index(data),cols)
        column=next((c for c in cols if c.attrib.get('min')==str(index) and c.attrib.get('max')==str(index)),None)
        if column is None: column=ET.SubElement(cols,tag('col'),{'min':str(index),'max':str(index)})
        column.set('hidden','1');column.set('width','18');column.set('customWidth','1')
    def identity(row): return row.get('_CCR记录ID') or '|'.join(str(row.get(k,'')) for k in ['高德POI ID','商户名称','平台展示电话'])
    existing={identity(row):element for element,row in entries}
    natural={'|'.join(row.get(k,'') for k in ['高德POI ID','商户名称','平台展示电话']):element for element,row in entries}
    maxrow=max([int(r.attrib['r']) for r in data],default=1)
    for row in p['rows']:
        target=existing.get(identity(row))
        if target is None: target=natural.get('|'.join(str(row.get(k,'')) for k in ['高德POI ID','商户名称','平台展示电话']))
        if target is None: maxrow+=1;target=ET.SubElement(data,tag('row'),{'r':str(maxrow)})
        for i,h in enumerate(headers): put(target,i+1,row.get(h,''))
    dim=sheet.find(tag('dimension'))
    if dim is not None: dim.set('ref','A1:'+letters(len(headers))+str(maxrow))
    filt=sheet.find(tag('autoFilter'))
    if filt is not None: filt.set('ref','A1:'+letters(len(headers))+str(maxrow))
    content[sheetname]=ET.tostring(sheet,encoding='utf-8',xml_declaration=True)
    fd,tmp=tempfile.mkstemp(prefix='.ccr-sync-',suffix='.xlsx',dir=os.path.dirname(file));os.close(fd)
    try:
        with zipfile.ZipFile(tmp,'w',zipfile.ZIP_DEFLATED) as out:
            for info in infos: out.writestr(info,content[info.filename])
        with open(file,'rb') as f:
            if hashlib.sha256(f.read()).hexdigest()!=signature: raise ValueError('Excel 在写入前发生变化，将重试同步')
        os.replace(tmp,file)
    finally:
        if os.path.exists(tmp):os.remove(tmp)
    with open(file,'rb') as f: signature=hashlib.sha256(f.read()).hexdigest()
    return {'signature':signature}
try:
    sys.stdout.reconfigure(encoding='utf-8');sys.stdin.reconfigure(encoding='utf-8');sys.stderr.reconfigure(encoding='utf-8')
    print(json.dumps(execute(json.load(sys.stdin)),ensure_ascii=False))
except Exception as e:
    print(str(e),file=sys.stderr);sys.exit(1)
