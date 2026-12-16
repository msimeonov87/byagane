# run.html = live.html с друго заглавие и преглед за споделяне. Пусни след всяка промяна на live.html.
s=open('live.html').read()
for a,b in [('<title>Мишо на живо – Ultrabalaton</title>','<title>Мишо на живо</title>'),
            ('content="Мишо на живо – Ultrabalaton 2027"','content="Мишо на живо"'),
            ('content="Къде е Мишо по 210-те км около Балатон, кога минава през пунктовете и колко време остава до финала."','content="Къде е Мишо сега – проследяване на живо от часовника."'),
            ]:
    assert a in s,a; s=s.replace(a,b)
open('run.html','w').write(s)
