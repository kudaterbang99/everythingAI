import sys
import asyncio
import edge_tts

async def generate_speech(text, output_path):
    try:
        communicate = edge_tts.Communicate(text, "id-ID-ArdiNeural", pitch="-4Hz", rate="+5%")
        await communicate.save(output_path)
    except Exception as e:
        print(f"Error in edge_tts: {e}", file=sys.stderr)
        sys.exit(1)

if __name__ == "__main__":
    if len(sys.argv) < 3:
        print("Usage: tts_male.py <text> <output_path>", file=sys.stderr)
        sys.exit(1)
    text = sys.argv[1]
    output_path = sys.argv[2]
    asyncio.run(generate_speech(text, output_path))
