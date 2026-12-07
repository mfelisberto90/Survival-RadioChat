/*
Freestanding 0BSD ROBUSTO COFDM encoder WebAssembly wrapper for Survival RadioChat.
Derived from aicodix/modem (robusto branch), Copyright (C) 2026 Ahmet Inan <inan@aicodix.de>.
*/

#include "encoder.hh"

typedef float value;
typedef DSP::Complex<value> cmplx;
typedef Encoder<value, cmplx, RATE> encoder_type;

static encoder_type encoder;
static bool started = false;

extern "C" {

__attribute__((visibility("default")))
unsigned char payload[Common::data_max];

__attribute__((visibility("default")))
float audio[encoder_type::audio_max];

static void zero_payload()
{
	for (int i = 0; i < Common::data_max; ++i)
		payload[i] = 0;
}

static int copy_audio()
{
	int len = encoder.audio_len;
	if (len < 0)
		len = 0;
	if (len > encoder_type::audio_max)
		len = encoder_type::audio_max;
	for (int i = 0; i < len; ++i)
		audio[i] = encoder.audio[i];
	return len;
}

__attribute__((visibility("default")))
int sample_rate()
{
	return RATE;
}

__attribute__((visibility("default")))
int audio_max_len()
{
	return encoder_type::audio_max;
}

__attribute__((visibility("default")))
int data_max_len()
{
	return Common::data_max;
}

__attribute__((visibility("default")))
int start(int oper_mode)
{
	if (oper_mode < 0 || oper_mode > 255) {
		started = false;
		return -1;
	}
	if (!encoder.start(oper_mode)) {
		started = false;
		return -1;
	}
	started = true;
	return copy_audio();
}

__attribute__((visibility("default")))
int pick_mode(int seconds, int length, int bpsk)
{
	if (seconds < 1 || seconds > 60 || length < 0 || length > Common::data_max)
		return -1;
	return encoder.pick_mode(seconds, length, bpsk != 0);
}

__attribute__((visibility("default")))
int payload_length()
{
	if (!started)
		return 0;
	return encoder.data_bytes;
}

__attribute__((visibility("default")))
int symbol_count()
{
	if (!started)
		return 0;
	return encoder.symbol_count;
}

__attribute__((visibility("default")))
int mod_bits()
{
	if (!started)
		return 0;
	return encoder.mod_bits;
}

__attribute__((visibility("default")))
int code_rate()
{
	if (!started || !encoder.codewords || encoder.code_order < 4 || encoder.code_order >= 32)
		return 0;
	return encoder.data_bits / encoder.codewords >> (encoder.code_order - 4);
}

__attribute__((visibility("default")))
int noise()
{
	if (!started)
		return -1;
	encoder.noise();
	return copy_audio();
}

__attribute__((visibility("default")))
int begin(int length, long long call_sign)
{
	if (!started) {
		zero_payload();
		return -1;
	}
	if (length < 0 || length > encoder.data_bytes || length > Common::data_max) {
		zero_payload();
		return -1;
	}
	if (call_sign <= 0 || call_sign >= 262144000000000LL) {
		zero_payload();
		return -1;
	}
	bool ok = encoder.begin(payload, length, call_sign);
	zero_payload();
	if (!ok)
		return -1;
	return 0;
}

__attribute__((visibility("default")))
int next()
{
	if (!started)
		return -1;
	encoder.next();
	return copy_audio();
}

__attribute__((visibility("default")))
int stop()
{
	zero_payload();
	if (!started)
		return -1;
	encoder.stop();
	started = false;
	return copy_audio();
}

}
