mod model;
pub(super) use model::{Loaded, run_heads};

#[cfg(test)]
mod tests {
    use super::model::{dequantize_dynamic_matmuls, tensor_to_f32};
    use tract_onnx::pb::{
        GraphProto, ModelProto, NodeProto, TensorProto, ValueInfoProto, tensor_proto::DataType,
    };

    #[test]
    fn dequantize_dynamic_matmuls_folds_quantized_projection_and_prunes_dead_nodes() {
        let mut proto = ModelProto {
            graph: Some(GraphProto {
                node: vec![
                    NodeProto {
                        input: vec!["x".into()],
                        output: vec!["x_q".into(), "x_s".into(), "x_zp".into()],
                        name: "dql".into(),
                        op_type: "DynamicQuantizeLinear".into(),
                        ..Default::default()
                    },
                    NodeProto {
                        input: vec!["x_s".into(), "w_s".into()],
                        output: vec!["s_mul".into()],
                        name: "scales".into(),
                        op_type: "Mul".into(),
                        ..Default::default()
                    },
                    NodeProto {
                        input: vec!["x_q".into(), "w_q".into(), "x_zp".into(), "w_zp".into()],
                        output: vec!["y_q".into()],
                        name: "mmi".into(),
                        op_type: "MatMulInteger".into(),
                        ..Default::default()
                    },
                    NodeProto {
                        input: vec!["y_q".into()],
                        output: vec!["y_f32".into()],
                        name: "cast".into(),
                        op_type: "Cast".into(),
                        ..Default::default()
                    },
                    NodeProto {
                        input: vec!["y_f32".into(), "s_mul".into()],
                        output: vec!["out".into()],
                        name: "out_mul".into(),
                        op_type: "Mul".into(),
                        ..Default::default()
                    },
                ],
                initializer: vec![
                    TensorProto {
                        dims: vec![2, 2],
                        data_type: DataType::Int8 as i32,
                        name: "w_q".into(),
                        raw_data: vec![2u8, (-4i8) as u8, 6u8, 8u8],
                        ..Default::default()
                    },
                    TensorProto {
                        dims: vec![2],
                        data_type: DataType::Int8 as i32,
                        name: "w_zp".into(),
                        raw_data: vec![0u8, 2u8],
                        ..Default::default()
                    },
                    TensorProto {
                        dims: vec![2],
                        data_type: DataType::Float as i32,
                        name: "w_s".into(),
                        float_data: vec![0.5, 0.25],
                        ..Default::default()
                    },
                ],
                output: vec![ValueInfoProto {
                    name: "out".into(),
                    ..Default::default()
                }],
                ..Default::default()
            }),
            ..Default::default()
        };

        assert_eq!(dequantize_dynamic_matmuls(&mut proto), 1);
        let graph = proto.graph.as_ref().unwrap();
        assert_eq!(graph.node.len(), 1);
        assert_eq!(graph.node[0].op_type, "MatMul");
        assert_eq!(graph.node[0].input, ["x", "w_q__dequant_f32"]);
        assert_eq!(graph.node[0].output, ["out"]);
        assert_eq!(graph.initializer.len(), 1);
        let deq = tensor_to_f32(&graph.initializer[0]).unwrap();
        // [(2 - 0)*0.5, (-4 - 2)*0.25, (6 - 0)*0.5, (8 - 2)*0.25]
        assert_eq!(deq, [1.0, -1.5, 3.0, 1.5]);

        // Running a second time on the FP32 graph is a no-op.
        assert_eq!(dequantize_dynamic_matmuls(&mut proto), 0);
    }
}
