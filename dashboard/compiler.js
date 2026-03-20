// Requires acorn.js (AST Parser) to be loaded globally

function compileScript(scriptText) {
  let ast;
  try {
    ast = acorn.parse(scriptText, { ecmaVersion: 2020 });
  } catch(e) {
    throw new Error(`Syntax Error at line ${e.loc.line}, column ${e.loc.column}:\n${e.message}`);
  }

  const code = [];
  let regCounter = 0;
  
  // Safe register allocator: we have MAX_REGISTERS = 16 in firmware
  const getReg = () => { 
    let r = regCounter++; 
    if(r >= 15) r = 0; 
    return r; 
  }

  const emit = (instr) => { 
    code.push(instr); 
    return code.length - 1; 
  };

  const hardwareVars = {
    temp:0, humid:1, press:2, adc0:3, adc1:4, adc2:5, adc3:6, adc4:7, adc5:8,
    dac1:9, dac2:10, led6:11
  };
  
  const aliases = {};
  const userVarsToReg = {};

  const resolveIdentifier = (name) => {
    if (aliases[name]) return aliases[name];
    return name;
  };

  function traverse(node) {
    if (node.type === 'Literal') {
      let r = getReg();
      emit(`LC ${r} ${parseFloat(node.value)}`);
      return r;
    }
    
    if (node.type === 'Identifier') {
      let name = resolveIdentifier(node.name);
      if (hardwareVars[name] !== undefined) {
        let r = getReg();
        emit(`LV ${r} ${hardwareVars[name]}`);
        return r;
      } else if (userVarsToReg[name] !== undefined) {
        return userVarsToReg[name];
      } else {
        throw new Error(`Lint Error: Undeclared variable '${node.name}'. You must map it first (e.g., 'let ${node.name} = adc0;')`);
      }
    }
    
    if (node.type === 'VariableDeclaration') {
      for (let decl of node.declarations) {
        let name = decl.id.name;
        if (hardwareVars[resolveIdentifier(name)] !== undefined) throw new Error(`Lint Error: Cannot redeclare reserved hardware endpoint '${name}'`);
        
        // Handle alias mapping: let pv1 = adc0;
        if (decl.init && decl.init.type === 'Identifier') {
           let initName = resolveIdentifier(decl.init.name);
           if (hardwareVars[initName] !== undefined) {
               aliases[name] = initName;
               continue; // No bytecode needed for zero-cost aliases
           }
        }
        
        let valReg = decl.init ? traverse(decl.init) : getReg();
        if (!decl.init) emit(`LC ${valReg} 0.0`);
        
        // It's a real dynamic user variable (like let threshold = 5.0)
        let r = getReg();
        let zeroReg = getReg();
        emit(`LC ${zeroReg} 0.0`);
        emit(`ADD ${r} ${valReg} ${zeroReg}`); // copy
        userVarsToReg[name] = r;
      }
      return null;
    }

    if (node.type === 'AssignmentExpression') {
      if (node.left.type !== 'Identifier') throw new Error("Lint Error: Only simple variable assignments supported");
      
      let originalName = node.left.name;
      let name = resolveIdentifier(originalName);
      let valReg = traverse(node.right);
      
      if (hardwareVars[name] !== undefined) {
        if (hardwareVars[name] < 9) throw new Error(`Lint Error: Cannot assign value to Read-Only input sensor '${originalName}' (mapped to ${name})`);
        emit(`SV ${hardwareVars[name]} ${valReg}`);
      } else {
        if (userVarsToReg[name] === undefined) {
          throw new Error(`Lint Error: Assignment to undeclared variable '${originalName}'. Define it first.`);
        }
        let r = userVarsToReg[name];
        let zeroReg = getReg();
        emit(`LC ${zeroReg} 0.0`);
        emit(`ADD ${r} ${valReg} ${zeroReg}`); 
      }
      return valReg;
    }

    if (node.type === 'BinaryExpression') {
      let r1 = traverse(node.left);
      let r2 = traverse(node.right);
      let rDest = getReg();
      let op = node.operator;
      
      if (op === '+') emit(`ADD ${rDest} ${r1} ${r2}`);
      else if (op === '-') emit(`SUB ${rDest} ${r1} ${r2}`);
      else if (op === '*') emit(`MUL ${rDest} ${r1} ${r2}`);
      else if (op === '/') emit(`DIV ${rDest} ${r1} ${r2}`);
      else if (op === '>') emit(`C_GT ${rDest} ${r1} ${r2}`);
      else if (op === '<') emit(`C_LT ${rDest} ${r1} ${r2}`);
      else if (op === '>=') {
        let rLt = getReg(); emit(`C_LT ${rLt} ${r1} ${r2}`);
        let rOne = getReg(); emit(`LC ${rOne} 1.0`);
        emit(`SUB ${rDest} ${rOne} ${rLt}`); // rDest = 1 - (a < b)
      }
      else if (op === '<=') {
        let rGt = getReg(); emit(`C_GT ${rGt} ${r1} ${r2}`);
        let rOne = getReg(); emit(`LC ${rOne} 1.0`);
        emit(`SUB ${rDest} ${rOne} ${rGt}`); // rDest = 1 - (a > b)
      }
      else throw new Error("Lint Error: Unsupported operator '" + op + "'");
      
      return rDest;
    }

    if (node.type === 'IfStatement') {
      let condReg = traverse(node.test);
      let jmpfIdx = emit(`JMPF ${condReg} TO_BE_FILLED_JMPF`); 
      
      traverse(node.consequent);
      
      if (node.alternate) {
        let jmpIdx = emit(`JMP TO_BE_FILLED_JMP`); 
        code[jmpfIdx] = code[jmpfIdx].replace('TO_BE_FILLED_JMPF', (code.length - jmpfIdx).toString());
        
        traverse(node.alternate);
        code[jmpIdx] = code[jmpIdx].replace('TO_BE_FILLED_JMP', (code.length - jmpIdx).toString());
      } else {
        code[jmpfIdx] = code[jmpfIdx].replace('TO_BE_FILLED_JMPF', (code.length - jmpfIdx).toString());
      }
      return null;
    }

    if (node.type === 'BlockStatement') {
      for (let s of node.body) traverse(s);
      return null;
    }
    
    if (node.type === 'ExpressionStatement') {
      traverse(node.expression);
      return null;
    }
    
    if (node.type === 'Program') {
      for (let s of node.body) traverse(s);
      return null;
    }

    throw new Error("Lint Error: Unsupported language construct: " + node.type);
  }

  traverse(ast);
  return code.join('\n') + '\nEND\n';
}

window.compileScript = compileScript;
