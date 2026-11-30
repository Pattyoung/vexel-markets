import { OandaReferenceProvider } from "../src/market/oanda";

test("recovers the authenticated pricing stream from a fresh snapshot",async()=>{
  let controller:ReadableStreamDefaultController<Uint8Array>;
  const send=(value:object)=>controller.enqueue(new TextEncoder().encode(JSON.stringify(value)+"\n"));
  const transport=jest.fn(async (_input:Parameters<typeof fetch>[0])=>
    new Response(new ReadableStream<Uint8Array>({start(stream){controller=stream;}})));
  const provider=new OandaReferenceProvider("101-001-12345-001","test-token",["EUR_USD"],transport);
  const wait=()=>new Promise(resolve=>setImmediate(resolve));
  const base={type:"PRICE",instrument:"EUR_USD",tradeable:true,bids:[{price:"1.10130"},{price:"1.10140"}],
    asks:[{price:"1.10170"},{price:"1.10160"}]};
  try {
    await provider.connect();
    expect(new URL(String(transport.mock.calls[0][0])).searchParams.get("snapshot")).toBe("true");
    send({...base,time:"2026-11-29T12:00:00.123456789Z"});
    send({...base,time:"2026-11-29T12:00:00.123456789Z"});
    send({...base,time:"2026-11-29T12:00:00.123444444Z"});
    await wait();
    const first=await provider.read(Date.now());
    expect(first).toMatchObject({bid:"1.10140",ask:"1.10160",sourceAt:"2026-11-29T12:00:00.123Z",
      sourceSequence:"2026-11-29T12:00:00.123456789Z"});
    expect(await provider.read(Date.now())).toBeUndefined();
    controller!.close();
    await wait();
    await expect(provider.read(Date.now())).rejects.toThrow("disconnected");
    await provider.connect();
    send({...base,time:"2026-11-29T12:00:01.123456789Z"});
    await wait();
    expect((await provider.read(Date.now()))?.epoch).not.toBe(first?.epoch);
  } finally {await provider.close();}
});
