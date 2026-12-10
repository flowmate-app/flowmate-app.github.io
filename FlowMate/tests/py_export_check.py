"""Check the Python export end to end: FlowMate's numbers against what the exported script gives
when it runs with the real FlowKit on the same FCS files.

    <python with flowkit and pandas> tests/py_export_check.py [set ...]      sets: gml plate wsp:<file>

For each set: open tests/py_export_page.js in headless Chrome (the app, from the sources), take the
script and FlowMate's counts and tables from the page, run the script, compare every population
count and every table cell. Exits non-zero on any difference.
"""
import html, json, math, os, pathlib, re, subprocess, sys, tempfile

HERE = pathlib.Path(__file__).resolve().parent
CHROME = os.environ.get('CHROME', r'C:\Program Files\Google\Chrome\Application\chrome.exe')


def page_output(set_name):
    dev = (HERE / 'app_dev.html').read_text(encoding='utf-8')
    page = HERE / '_py_export.html'
    page.write_text(dev.replace('<!--SELFTEST-->', '<script src="py_export_page.js"></script>'), encoding='utf-8')
    url = page.as_uri() + '?set=' + set_name
    dom = subprocess.run([CHROME, '--headless=new', '--disable-gpu', '--no-first-run', '--allow-file-access-from-files',
                          '--virtual-time-budget=120000', '--dump-dom', url], capture_output=True, timeout=600).stdout.decode('utf-8', 'replace')
    page.unlink()
    m = re.search(r'<pre id="pyout">(.*?)</pre>', dom, re.S)
    if not m:
        sys.exit(set_name + ': the page did not finish')
    return json.loads(html.unescape(m.group(1)))


def close(a, b, rel=1e-6):
    fa, fb = a is None or (isinstance(a, float) and math.isnan(a)), b is None or (isinstance(b, float) and math.isnan(b))
    if fa or fb:
        return fa and fb
    return abs(a - b) <= rel * max(1.0, abs(a), abs(b))


def check(set_name):
    import pandas as pd
    out = page_output(set_name)
    if out['errors']:
        print(set_name, 'page errors:', *out['errors'], sep='\n  ')
    tmp = pathlib.Path(tempfile.mkdtemp(prefix='pyexp_'))
    script = tmp / 'analysis.py'
    script.write_text(out['code'], encoding='utf-8')
    folder = (HERE / out['folder']).resolve()
    if out.get('files'):                 # samples that exist only in the page, written as FCS
        import base64
        folder = tmp / 'fcs'
        folder.mkdir()
        for name, b64 in out['files'].items():
            (folder / name).write_bytes(base64.b64decode(b64))
    run = subprocess.run([sys.executable, str(script), str(folder)], capture_output=True, text=True, timeout=1800)
    if run.returncode:
        print(run.stdout[-2000:], run.stderr[-4000:])
        return 1
    res = next(p for p in tmp.iterdir() if p.is_dir() and p.name.endswith('_results'))
    pops = pd.read_csv(res / 'populations.csv')
    bad = 0
    for _, r in pops.iterrows():
        want = out['counts'].get(r['file'], {}).get(r['population'])
        got = None if pd.isna(r['events']) else float(r['events'])
        if not close(want, got, 0):
            bad += 1
            if bad <= 15:
                print('  count  %-22s %-40s FlowMate %s  FlowKit %s' % (r['file'], r['population'], want, got))
    ncells = 0
    for t in out['tables']:
        f = res / (re.sub(r'[^a-z0-9]+', '_', (t['name'] or 'table').lower()).strip('_') + '.csv')
        df = pd.read_csv(f).set_index('file')
        for row in t['rows']:
            for col, want in zip(t['head'][2:], row['cells']):
                got = df.loc[row['file'], col]
                got = None if pd.isna(got) else float(got)
                ncells += 1
                if not close(want, got, 1e-5):
                    bad += 1
                    if bad <= 30:
                        print('  table  %-22s %-50s FlowMate %s  Python %s' % (row['file'], col[:50], want, got))
    if out.get('metrics') and (res / 'metrics.csv').exists():
        mdf = pd.read_csv(res / 'metrics.csv').set_index('file')
        for file, vals in out['metrics'].items():
            for name, want in vals.items():
                got = mdf.loc[file, name]
                got = None if pd.isna(got) else float(got)
                ncells += 1
                if not close(want, got, 1e-5):
                    bad += 1
                    print('  metric %-22s %-20s FlowMate %s  Python %s' % (file, name, want, got))
    keep = HERE / ('_py_export_' + re.sub(r'\W+', '_', set_name) + '.py')
    keep.write_text(out['code'], encoding='utf-8')
    print('%s: %d populations × samples, %d table and metric cells, %d differences%s' % (set_name, len(pops), ncells, bad,
          ('; notes: ' + ' | '.join(out['warnings'])) if out['warnings'] else ''))
    return 1 if bad else 0


if __name__ == '__main__':
    sets = sys.argv[1:] or ['gml']
    sys.exit(max(check(s) for s in sets))
