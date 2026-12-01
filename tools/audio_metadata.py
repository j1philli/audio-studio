"""Bounded-memory envelopes for mono/stereo PCM16, including long episodes."""
import array,json,sys,wave
with wave.open(sys.argv[1],'rb') as audio:
    rate=audio.getframerate(); frames=audio.getnframes(); channels=audio.getnchannels()
    if audio.getsampwidth()!=2 or channels not in (1,2) or not 8000<=rate<=192000 or not frames:
        raise ValueError('Expected nonempty mono or stereo PCM16 audio at a supported sample rate')
    duration=frames/rate
    if duration>7200:
        raise ValueError('Audio exceeds the two-hour duration limit')
    peaks=[0]*min(480,frames); offset=0
    while True:
        raw=audio.readframes(65536)
        if not raw: break
        values=array.array('h',raw)
        if sys.byteorder!='little': values.byteswap()
        if len(raw)%(2*channels): raise ValueError('Incomplete PCM frame')
        count=len(values)//channels; first=0
        while first<count:
            bucket=min(len(peaks)-1,(offset+first)*len(peaks)//frames)
            boundary=((bucket+1)*frames+len(peaks)-1)//len(peaks)
            last=min(count,boundary-offset)
            peaks[bucket]=max(peaks[bucket],max(map(abs,values[first*channels:last*channels])))
            first=last
        offset+=count
    if offset!=frames: raise ValueError('Incomplete PCM audio')
print(json.dumps(dict(duration=duration,peaks=[value/32768 for value in peaks])))
