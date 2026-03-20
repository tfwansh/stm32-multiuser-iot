#ifndef SCRIPT_ENGINE_H
#define SCRIPT_ENGINE_H

#include <stdint.h>
#include <stdbool.h>

/* Variable References */
typedef enum {
    VAR_TEMP = 0,
    VAR_HUMID,
    VAR_PRESS,
    VAR_ADC0,
    VAR_ADC1,
    VAR_ADC2,
    VAR_ADC3,
    VAR_ADC4,
    VAR_ADC5,
    VAR_DAC1,
    VAR_DAC2,
    VAR_LED6,
    VAR_MAX
} ScriptVar;

/* Opcodes */
typedef enum {
    OP_END = 0,
    OP_LOAD_VAR,      // R[arg1] = VAR[arg2]
    OP_LOAD_CONST,    // R[arg1] = farg
    OP_STORE_VAR,     // VAR[arg1] = R[arg2]
    OP_ADD,           // R[arg1] = R[arg2] + farg (if arg2 == -1, farg is used? No: R[arg1] = R[arg2] + R[arg3], but arg3 is farg? Let's use arg1:dest, arg2:src1, farg:src2_reg)
                      // Actually simpler: R[dest] = R[arg1] op R[arg2]
    OP_SUB,
    OP_MUL,
    OP_DIV,
    OP_CMP_GT,        // R[dest] = (R[arg1] > R[arg2]) ? 1.0 : 0.0
    OP_CMP_LT,
    OP_JMP_FALSE,     // if (R[arg1] == 0) PC += arg2
    OP_JMP            // PC += arg1
} Opcode;

typedef struct {
    Opcode op;
    int dest;
    int arg1;
    union {
        int arg2;
        float farg;
    };
} Instruction;

#define MAX_INSTRUCTIONS 128
#define MAX_REGISTERS 16

/* External initialization / parser */
void script_engine_init(void);
/* Parse textual bytecode into Instruction array */
bool script_parse(const char* payload);

/* Inputs to the script engine */
typedef struct {
    float temp;
    float humid;
    float press;
    float adc[6];
} ScriptInputs;

/* Outputs from the script engine */
typedef struct {
    uint32_t dac1;
    uint32_t dac2;
    bool led6;
    bool outputs_changed; // flag set to true if script modified outputs
} ScriptOutputs;

/* Run one iteration of the script */
void script_execute(const ScriptInputs* inputs, ScriptOutputs* outputs);

#endif // SCRIPT_ENGINE_H
